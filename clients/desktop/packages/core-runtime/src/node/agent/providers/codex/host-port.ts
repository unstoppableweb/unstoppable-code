import type { PlanExitRequestEvent } from '@canopy/agent-transcript/chat-state/types';
import type { DelegationParent } from '../../../chat/delegation/parent';
/*
 * What the Codex provider runtime asks of the host process (CAN-9909, Lane 3 PR 5).
 *
 * Electron main composes this port in `canopy-runtime/desktop-runtime.ts`
 * (backed by `agent-host-adapters/desktop-codex-provider-host.ts`). A daemon
 * agent host composes it from its own services and host-request adapters.
 * Codex provider modules in `@canopy/desktop-shared/node/agent/providers/codex/*`
 * never import `electron` or anything from `apps/desktop-app`.
 */
import type { PersistedChatMessage } from '@canopy/agent-transcript';
import type { AssistantMode } from '@canopy/agent-transcript/chat-state/assistant-mode';
import type { ModelHarness } from '@canopy/agent-transcript/chat-state/model-harnesses';
import type { AiCreditsRoutingState } from '@canopy/agent-transcript/chat-state/types';
import type { AgentModelConfig } from '@canopy/protocol/agent-model-config';
import type { AgentProviderType } from '@canopy/protocol/agent-providers';
import type { AiGatewayToolSchemaProfile } from '@canopy/protocol/ai-gateway-models';
import type { ApprovalMode } from '@canopy/protocol/approval-policy';
import type { CodexAccountModelAccessFailure } from '@canopy/protocol/auth-recovery';
import type { CodexSpeed } from '@canopy/protocol/automations';
import type { InterfaceToolName } from '@canopy/protocol/canopy-core';
import type { ChatModel } from '@canopy/protocol/chat-models';
import type {
  AgentDelegationTranscript,
  AgentDelegationTranscriptItem,
} from '@canopy/protocol/delegation';
import type { WorkOwner } from '@canopy/protocol/llm-gateway';
import type {
  ChatTabPluginSelections,
  PluginSelectionTombstones,
} from '@canopy/protocol/plugins/selections';

import type { GatewayModelEntry } from '@canopy/protocol/llm-gateway';
import type {
  InvocableInventoryEntry,
  InvocableInventoryKind,
} from '@canopy/agent-transcript/chat-state/invocable-inventory';
import type {
  TelemetryAttentionReason,
  TelemetryAttentionState,
} from '@canopy/protocol/telemetry';
import type { WorkspaceType } from '@canopy/protocol/workspace-type';
import type { DelegationTranscriptChange } from '../../../chat/delegation/transcript-port';
import type { AgentSessionHostInterfacePort } from '../../session';
import type { LedgerContainer } from '@canopy/protocol/canopy-core';
import type { CanopyProxyError } from '@canopy/protocol';
import type {
  CodexGatewayStreamOutcome,
  GatewayInferenceAdapter,
} from '../../../model-broker/gateway-proxy';
import type {
  AgentChatTarget,
  AgentSessionOptions,
  AgentSessionWorkflowAttachmentRef,
  SessionExecutionObservabilityIngest,
  SessionProviderRunClassification,
  SessionProviderRunDescriptor,
  SessionProviderRunGeneration,
  UsageLimitedChatEntry,
} from '../../session';
import type {
  CodexAmbientSecretEnvContract,
  CodexChatEventDrop,
  CodexConfigContract,
  CodexHostExtension,
  CodexJsonValue,
  CodexRuntimeEnvironmentProfileContract,
  CodexSpeedAdmissionContract,
  CodexSpeedRouteFactsContract,
  CodexSpeedRouteProfileContract,
} from './types';

export interface CodexProviderHostPathsPort {
  getDataDir(): string;
  getAgentSecretAmbientEnvDir(): string;
}

export interface CodexProviderHostLoggingPort {
  warn(message: string, details?: unknown): void;
  error(message: string, details?: unknown): void;
  reportAppError(error: unknown, context: { readonly source: string }): void;
}

export interface CodexProviderHostWorkerContextPort {
  assertAgentWorkerContext(entry: string): void;
  hasWorkerContext(): boolean;
}

export interface CodexProviderHostOllamaPort {
  resolveCodexCompatibleOllamaInvocation(
    model: ChatModel | undefined,
    options: {
      readonly ensureRunningReason?: 'chat';
      readonly assertInstalled: true;
    },
  ): Promise<{
    runtimeModel: string;
    envOverride?: Record<string, string>;
    codexConfig?: CodexConfigContract;
  }>;
}

export interface CodexAccountProxySessionRouteResult {
  readonly env: Readonly<Record<string, string>>;
  readonly accountKey: string;
  readonly codexConfig?: CodexConfigContract;
}

export interface CodexProviderHostAccountProxyPort {
  readonly codexProviderId: string;
  previewAccountProxySessionRoute(
    options: {
      readonly harness: 'codex';
      readonly model: string | undefined;
      readonly workspaceId?: string;
      readonly worktreeId?: string;
      readonly requiredConnectionId?: string;
      readonly resolveWorkOwner: () => Promise<WorkOwner | undefined>;
    },
    requireKnownAbsence?: boolean,
    readOptions?: { readonly allowRepair?: boolean },
  ): Promise<boolean>;
  resolveAccountProxySessionRoute(options: {
    readonly harness: 'codex';
    readonly model: string | undefined;
    readonly sessionId: string;
    readonly parentSessionId?: string;
    readonly workspaceId?: string;
    readonly worktreeId?: string;
    readonly requiredConnectionId?: string;
    readonly signal?: AbortSignal;
    readonly checkpointQuota?: boolean;
    readonly resolveWorkOwner: () => Promise<WorkOwner | undefined>;
  }): Promise<CodexAccountProxySessionRouteResult | null>;
  watchAccountProxySwitches(
    sessionId: string,
    emit: (event: unknown) => void | Promise<void>,
  ): () => void;
}

export interface CodexQuotaObservation {
  readonly startedAt: number;
}

export interface CodexAiCreditsRoutingContext {
  readonly cskToken: string;
  readonly accountIdentity: string;
  readonly email: string | null;
  readonly creditsEligible: boolean;
  readonly creditsEligibilityKnown: boolean;
  readonly cloudBaseUrl: string;
  readonly guestPrincipal: boolean;
}

export interface CodexAiCreditsRoutingAttempt {
  readonly modelId?: string;
  readonly reason: 'session-override' | 'mode' | 'no-native-auth';
}

export type CodexAiCreditsRoutingDecision =
  | { readonly kind: 'native' }
  | { readonly kind: 'route'; readonly attempt: CodexAiCreditsRoutingAttempt }
  | { readonly kind: 'no-billing-source' };

export type CodexGatewayModelEntryContract = GatewayModelEntry;

export interface CodexOrgGatewayCredentialResult {
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly credentialVersion: string;
}

export interface CodexAiCreditsAttributionContract {
  readonly workOwner?: WorkOwner;
  readonly workspaceName?: string;
  readonly worktreeName?: string;
  readonly organizationProjectId?: string;
}

export interface CodexProviderHostAiCreditsPort {
  clearSessionProxyFailure(sessionKey: string): void;
  clearSessionStreamOutcome(sessionKey: string): void;
  consumeLocalStreamInterruption(
    sessionKey: string,
    turnStartedAt: number,
    now?: number,
  ): CanopyProxyError | undefined;
  consumeSessionProxyFailure(sessionKey: string): CanopyProxyError | undefined;
  detectAiCreditsNoBillingSource(value: unknown): boolean;
  isCodexStreamDisconnectFailure(data: unknown): boolean;
  markProviderQuotaReached(
    provider: AgentProviderType,
    resetsAt: number | undefined,
    observation: CodexQuotaObservation,
  ): void;
  recordSessionProxyFailure(
    sessionKey: string,
    failure: CanopyProxyError,
  ): void;
  recordSessionStreamOutcome(
    sessionKey: string,
    outcome: CodexGatewayStreamOutcome,
  ): void;
  startQuotaObservation(startedAt?: number): CodexQuotaObservation;
  buildCodexProxyConfigObject(
    entry: CodexGatewayModelEntryContract,
    proxyBaseUrl: string,
    attribution?: CodexAiCreditsAttributionContract,
  ): CodexConfigContract;
  buildOrgGatewayCodexBaseUrl(baseUrl: string): string;
  buildProxyBaseUrl(cloudBaseUrl: string, harness: 'claude' | 'codex'): string;
  emitAiCreditsNoBillingSource(
    emit: (data: unknown) => void | Promise<void>,
    provider: AgentProviderType,
  ): void | Promise<void>;
  emitAiCreditsRoutingStatus(
    emit: (data: unknown) => void | Promise<void>,
    provider: AgentProviderType,
    active: boolean,
    accountProxyRouted?: boolean,
  ): void | Promise<void>;
  emitAiCreditsUsageLimitReached(
    emit: (data: unknown) => void | Promise<void>,
    provider: AgentProviderType,
    resetsAt?: number,
  ): void | Promise<void>;
  getAiCreditsRoutingContext(
    options?:
      | { readonly owner?: WorkOwner; readonly forceRefresh?: boolean }
      | boolean,
  ): Promise<CodexAiCreditsRoutingContext | null>;
  hasUserSuppliedProviderCredential(
    provider: 'claude' | 'codex',
    workspaceId?: string,
    environmentRuntime?: 'agent' | 'pipeline',
  ): boolean;
  isAiCreditsChosenOverAccountProxy(
    aiCreditsRouting?: AiCreditsRoutingState,
    subscriptionBillingOverride?: boolean,
  ): boolean;
  markOrgGatewayCredentialRejected(
    organizationId: string,
    status: 401 | 403,
    credentialVersion?: string,
    expectedAccountId?: string,
  ): Promise<void>;
  orgGatewayInferenceAdapterOption(
    entry: Pick<CodexGatewayModelEntryContract, 'baseUrl' | 'gatewayKind'>,
  ): { inferenceAdapter?: GatewayInferenceAdapter };
  resolveAiCreditsRoutingDecision(
    aiCreditsRouting: AiCreditsRoutingState | undefined,
    provider: AgentProviderType,
    checkNativeAuth: () => Promise<boolean>,
    subscriptionBillingOverride?: boolean,
  ): Promise<CodexAiCreditsRoutingDecision>;
  resolveGatewayModelEntry(
    modelId: string | undefined,
  ): CodexGatewayModelEntryContract | undefined;
  resolveOrgGatewayCredential(
    entry: CodexGatewayModelEntryContract,
    owner: WorkOwner | undefined,
  ): Promise<CodexOrgGatewayCredentialResult>;
  resolveSessionAiCreditsAttribution(
    session: AgentSessionOptions,
  ): Promise<CodexAiCreditsAttributionContract>;
  routingAttemptOf(
    decision: CodexAiCreditsRoutingDecision,
  ): CodexAiCreditsRoutingAttempt | null;
}

export interface CodexProviderAccountIdentity {
  readonly providerAccountKey: string;
  readonly accountEmail: string;
  readonly planType: string | null;
}

export interface CodexProviderHostAuthPort {
  isProviderNativelyAuthenticated(
    provider: Extract<AgentProviderType, 'claude' | 'codex'>,
    reason: string,
  ): Promise<boolean>;
  isProviderNativelyAuthenticatedBeforeRefusal(
    provider: Extract<AgentProviderType, 'claude' | 'codex'>,
    reason: string,
  ): Promise<boolean>;
  isProviderNativelyAuthenticatedForRouting(
    provider: Extract<AgentProviderType, 'claude' | 'codex'>,
    reason: string,
  ): Promise<boolean>;
  peekProviderAccountIdentity(
    provider: Extract<AgentProviderType, 'claude' | 'codex'>,
  ): CodexProviderAccountIdentity | null;
  refreshProviderAuthAfterNativeFailure(
    provider: Extract<AgentProviderType, 'claude' | 'codex'>,
    nowMs?: number,
  ): boolean;
}

export type CodexModelGatewayRequirement =
  | { readonly kind: 'unrestricted' }
  | { readonly kind: 'enforced'; readonly organizationIds: readonly string[] }
  | {
      readonly kind: 'blocked';
      readonly reason: 'account-unavailable' | 'organization-unavailable';
    };

export interface CodexSpeedCatalogModelContract {
  id: string;
  model: string;
  tiers: string[] | null;
  source: 'serviceTiers' | 'additionalSpeedTiers' | 'unknown';
  displayName?: string;
  hidden?: boolean;
  isDefault?: boolean;
  reasoningEfforts?: string[];
  contextWindow?: number;
  maxContextWindow?: number;
  autoCompactTokenLimit?: number;
  effectiveContextWindowPercent?: number;
}

export interface CodexSpeedCatalogContract {
  generation: number;
  status: 'ready' | 'unknown';
  fetchedAt: number | null;
  expiresAt: number | null;
  truncated: boolean;
  models: CodexSpeedCatalogModelContract[];
  denials: Array<{
    model: string;
    expiresAt: number;
    route?: 'account-proxy';
  }>;
  error?: string;
  routes?: Partial<
    Record<
      'account-proxy',
      {
        revision: number;
        status: 'ready' | 'unknown';
        fetchedAt: number | null;
        expiresAt: number | null;
        truncated: boolean;
        models: CodexSpeedCatalogModelContract[];
        error?: string;
      }
    >
  >;
}

export interface CodexProviderHostModelGatewayAndRoutingPort {
  checkModelGatewayRoute(
    modelId: string | undefined,
    owner: WorkOwner | undefined,
  ): Promise<{ ok: true; orgRoute: boolean } | { ok: false; message: string }>;
  getModelGatewayRequirementForOwner(
    owner: WorkOwner | undefined,
    callSite?: string,
  ): Promise<CodexModelGatewayRequirement>;
  resolveCodexAccountModelAccessFailure(input: {
    readonly error: string | undefined;
    readonly codexErrorInfo?: unknown;
    readonly owner: WorkOwner | undefined;
    readonly turnModel?: string;
  }): Promise<CodexAccountModelAccessFailure | null>;
  assertCodexSpeedAvailable(request: {
    readonly speed: CodexSpeed;
    readonly route: CodexSpeedRouteFactsContract;
  }): Promise<CodexSpeedAdmissionContract>;
  /** Synchronous account evidence at the app-server write boundary. */
  getCodexSpeedCatalogSnapshot(): CodexSpeedCatalogContract;
  readCodexSpeedCatalog(options?: {
    readonly route?: 'account-proxy';
    readonly force?: boolean;
  }): Promise<CodexSpeedCatalogContract>;
  reportCodexSpeedRejection(report: {
    readonly speed: CodexSpeed;
    readonly kind:
      | 'model'
      | 'tier'
      | 'access'
      | 'auth'
      | 'network'
      | 'rate-limit'
      | 'capacity'
      | 'unknown';
    readonly generation: number;
    readonly runtimeModel: string;
    readonly routeProfile: CodexSpeedRouteProfileContract;
  }): boolean;
  getMockLlmOrigin(): string | null;
}

export interface CodexProviderHostApprovalsAndMcpPort {
  readonly approvalRequestResolvedMessage: string;
  readonly deferredToolsReloadCoordinator: {
    hasActiveReload(scope: AgentChatTarget): boolean;
    markToolResultDelivered(
      scope: AgentChatTarget,
      toolCallId: string,
    ): boolean | void;
  };
  getMcpHttpProxyService(): {
    ensureStarted(): Promise<void>;
    registerRoute(registration: {
      sessionId: string | null;
      serverId: string;
      configId: string;
      displayName: string;
      upstreamUrl: string;
      headers: Record<string, string>;
      oauthEnabled: boolean;
      requireToolCallGate?: boolean;
      routeKey?: string;
      snapshotKey?: string;
    }): Promise<string>;
    unregisterRoutesForOwner?(ownerId: string): void;
    unregisterRoutesForSession(sessionId: string): void;
    getSessionMcpRoute(
      sessionId: string,
      serverId: string,
      configId: string,
    ): { displayName: string } | undefined;
    getCodexCapabilityAuthorityIds(
      mcpServers: Record<string, unknown>,
    ): string[];
    getLegacyCodexCapabilityAuthorityIds(
      mcpServers: Record<string, unknown>,
    ): string[];
    getRouteUrl?(routeId: string): string;
  };
  rejectAllPendingMcpRequestsForSession(sessionKey: string): void;
}

export interface CodexProviderHostSecretsPort {
  ambientSecretModeChanged(scope: AgentChatTarget): Promise<void>;
  openCodexAmbientSecretEnv(input: {
    readonly scope: AgentChatTarget;
    readonly getApprovalMode: () => ApprovalMode;
    readonly restart: () => boolean;
  }): Promise<CodexAmbientSecretEnvContract>;
  isRunWithSecretsSupported(): boolean;
  agentSecretUseTools(host: {
    scope: AgentChatTarget;
    root: string;
    agentName: string;
    stopTurn?: () => void;
  }): CodexHostExtension<
    'agentSecretTools',
    {
      runWithSecrets: (
        input: {
          command: string;
          env: Record<string, string>;
          stdin?: string;
          cwd?: string;
          timeoutMs?: number;
        },
        options: { toolUseId?: string; signal?: AbortSignal },
      ) => Promise<unknown>;
      writeSecretsFile: (
        input: {
          path: string;
          format: 'dotenv' | 'json' | 'raw';
          entries: Record<string, string>;
          mode?: 'merge' | 'replace';
        },
        options: { toolUseId?: string; signal?: AbortSignal },
      ) => Promise<unknown>;
    }
  >;
}

export interface CodexProviderHostWorkOwnerPort {
  captureSessionWorkOwner(session: AgentSessionOptions): void;
  resolveAiCreditsScopeOwner(
    scope?: CodexHostExtension<'aiCreditsScopeRequest'>,
  ): Promise<WorkOwner | undefined>;
  resolveSessionWorkOwner(
    session: AgentSessionOptions,
  ): Promise<WorkOwner | undefined>;
}

export interface CodexProviderHostWorkspaceAndChatPort {
  isCoworkWorkspace(projectId: string): boolean;
  resolveCoworkWorkspaceId(projectId: string): string;
  buildCoworkDispatchSystemPromptAppend(
    harness: Exclude<AgentProviderType, 'ollama'>,
    localMemoryEnabled: boolean,
    privateMemory?: boolean,
    includeChatVisuals?: boolean,
  ): string;
  resolveWorktreeCwd(
    projectId: string,
    worktreeId: string,
    selectedRepoId?: string,
  ): string;
  resolveWorkspaceRecordingSnapshot(projectId: string): Promise<{
    readonly name: string;
    readonly type?: WorkspaceType;
  }>;
  resolveCodexRuntimeEnvironmentProfile(request: {
    readonly runtime: 'agent';
    readonly workspaceId?: string;
  }): CodexRuntimeEnvironmentProfileContract;
  isCodeGraphAvailableForWorkspace(projectId: string): boolean;
  chatVisualsEligible(target: {
    providerType?: string;
    surface: 'codex-worktree' | 'codex-cowork';
    assistantMode?: 'default' | 'app-advisor' | 'pipeline-editor';
    key?: 'show_visual' | 'preview_visual';
  }): boolean;
  readLocalMemoryEnabledPreference(): Promise<boolean>;
  resolveLocalMemoryPolicy(input: {
    projectId: string;
    worktreeId: string;
  }): Promise<{
    readonly kind: string;
    readonly privateMemory?: boolean;
    [key: string]: unknown;
  }>;
  guardBotEntry(projectId: string): Promise<void>;
  botChatSessionHasMemoryTools(target: {
    readonly projectId: string;
    readonly chatId: string;
  }): boolean;
  /** CAN-10156: the Bot chat session's tools with the Bot modes switch on. */
  botChatSessionHasDecisionTool?(target: {
    readonly projectId: string;
    readonly chatId: string;
  }): boolean;
  /** The Bot chat session's tools with the Bot work switch on. */
  botChatSessionHasWorkTools?(target: {
    readonly projectId: string;
    readonly chatId: string;
  }): boolean;
  readChatTabsFile(
    projectId: string,
    worktreeId: string,
  ): Promise<{
    tabs: Array<{
      id: string;
      model?: string;
      executionHarness?: ModelHarness;
      modelSelectionMode?: string;
      autoModel?: boolean;
      aiCreditsRouting?: AiCreditsRoutingState;
      subscriptionBillingOverride?: boolean;
      sdkSessionId?: string;
      codexReconstructionSeedId?: string;
      forkedFrom?: {
        atMessageId?: string;
        continuedFromProvider?: string;
      };
    }>;
  }>;
  readChatTranscript(
    projectId: string,
    worktreeId: string,
    chatId: string,
    includeSubagentMessages?: boolean,
  ): Promise<PersistedChatMessage[]>;
  findCodexRolloutFiles(
    sessionsRoot: string,
    threadId: string,
    limit?: number,
  ): Promise<string[]>;
  parseFrontmatter<T>(markdown: string): T | null;
  commitCodexRepairThreadId(
    target: AgentChatTarget,
    sourceId: string,
    replacementId: string,
    canCommit: () => boolean,
  ): Promise<boolean>;
  commitPendingPlanExit(event: PlanExitRequestEvent): Promise<void>;
  getAttentionTracker(): {
    mark(signal: {
      projectId: string;
      worktreeId: string;
      chatId: string;
      state: Extract<TelemetryAttentionState, 'needs_input' | 'blocked'>;
      reason: TelemetryAttentionReason;
      sourceId?: string;
      detail?: string;
      [key: string]: unknown;
    }): void;
    clear(
      projectId: string,
      worktreeId: string,
      chatId: string,
      sourceId?: string,
    ): void;
  };
  noteChatSessionEvent(
    target: AgentChatTarget,
    provider: AgentProviderType,
    event: unknown,
  ): { readonly kind: string; readonly detail?: string } | null;
  bindInMemoryAttachments(
    binding: CodexHostExtension<'workflowTurnAttachments'>,
    turnId: string | undefined,
    refs: readonly AgentSessionWorkflowAttachmentRef[] | undefined,
  ): void;
}

export interface CodexProviderRunHandleContract {
  readonly generation: SessionProviderRunGeneration;
  readonly threadId: string;
  readonly turnId: string;
  readonly executionUserMessageId: string;
  readonly origin: 'dispatched' | 'provider_owned';
}

export interface CodexSkillUsageTurnContract {
  readonly id: string;
  readonly eligible: boolean;
  readonly used: Set<string>;
}

export interface CodexSkillUsageTrackerContract {
  startTurn(id: string, eligible: boolean): CodexSkillUsageTurnContract;
  currentTurn(): CodexSkillUsageTurnContract | undefined;
  endTurn(): void;
  observeInvocation(
    turn: CodexSkillUsageTurnContract | undefined,
    text: string,
    entries: readonly InvocableInventoryEntry[],
  ): void;
  observeEntry(
    turn: CodexSkillUsageTurnContract | undefined,
    entry: InvocableInventoryEntry,
  ): void;
  claimToolCall(
    id: string,
    subagent: boolean,
  ): CodexSkillUsageTurnContract | undefined;
  dispose(): void;
}

export interface CodexExecutionObservabilityIngest extends Omit<
  SessionExecutionObservabilityIngest,
  'recordSessionDiagnostic'
> {
  recordSessionDiagnostic(record: object): void;
  setChatTurnServedModel(sessionKey: string, servedModel: string): void;
}

export type CodexUsageLimitedEntryInput = Omit<
  UsageLimitedChatEntry,
  'workspaceName' | 'chatTitle'
> & {
  workspaceName?: string;
  chatTitle?: string;
};

export interface CodexProviderHostObservabilityPort {
  recordChatEventDropped(drop: CodexChatEventDrop): void;
  isCodexSubagentTerminalEvent(data: unknown, rootThreadId?: string): boolean;
  isRootTerminalChatEventData(
    data: unknown,
    codexRootThreadId?: string,
    codexRootTurnId?: string,
  ): boolean;
  readCodexRootThreadId(data: unknown): string | undefined;
  createSkillUsageTracker(
    origin: AgentChatTarget,
  ): CodexSkillUsageTrackerContract;
  getExecutionObservabilityIngest(): CodexExecutionObservabilityIngest;
  buildAccountProxyUsageLimitedEntry(
    input: CodexUsageLimitedEntryInput,
    event: unknown,
  ): UsageLimitedChatEntry | null;
  buildUsageLimitedEntry(
    input: CodexUsageLimitedEntryInput,
  ): UsageLimitedChatEntry;
  classifyAccountChangeResumeReason(
    provider: AgentProviderType,
    event: unknown,
    accountScope: 'native' | 'ai_credits' | 'local',
  ): string | null;
  recordUsageLimitedChat(entry: UsageLimitedChatEntry): Promise<void>;
  providerRunReconciliation: {
    attachProviderRunEvent<T extends object>(
      data: T,
      run: CodexProviderRunHandleContract,
      phase: 'running' | 'late',
    ): T;
    classifyProviderRunEvent(
      data: unknown,
      scope?: AgentChatTarget,
    ): SessionProviderRunClassification;
    copyProviderRunProvenance<T extends object>(source: unknown, target: T): T;
    createProviderRunGeneration(
      scope: AgentChatTarget,
    ): SessionProviderRunGeneration;
    getProviderRunDescriptor(
      event: unknown,
    ): SessionProviderRunDescriptor | undefined;
    observeProviderRunItem(
      handle: CodexProviderRunHandleContract,
      itemId: string,
      itemType: string,
    ): void;
    pinProviderRun(handle: CodexProviderRunHandleContract): void;
    registerProviderRun(
      generation: SessionProviderRunGeneration,
      identity: Omit<CodexProviderRunHandleContract, 'generation'>,
    ): CodexProviderRunHandleContract;
    retireProviderRunGeneration(generation: SessionProviderRunGeneration): void;
    settleProviderRun(handle: CodexProviderRunHandleContract): void;
    unpinProviderRun(handle: CodexProviderRunHandleContract): void;
  };
}

export interface CodexSelectedCapabilityRootContract {
  readonly id: string;
  readonly location: {
    readonly type: 'environment';
    readonly environmentId: string;
    readonly path: string;
  };
}

export interface CodexResolvedPluginsContract {
  readonly selectedCapabilityRoots: Array<{
    id: string;
    location: {
      type: 'environment';
      environmentId: string;
      path: string;
    };
  }>;
  readonly codexMcpServers: CodexConfigContract;
  readonly mcpServers: Record<string, unknown>;
  readonly mcpServerBindings: Record<string, unknown>;
  readonly mcpCapabilityIdentities?: Record<string, unknown>;
  readonly mcpAuthTargets?: Record<
    string,
    { serverId: string; configId: string }
  >;
  readonly warnings: string[];
  readonly timings?: {
    selectionMs: number;
    mcpMs: number;
    materializationMs: number;
    publishMs: number;
    totalMs: number;
  };
}

export interface CodexProviderHostPluginsPort {
  readonly builtinAppPluginName: string;
  resolveEffectiveChatPluginContext(
    selections: ChatTabPluginSelections | undefined,
    target: AgentChatTarget,
    options:
      | boolean
      | {
          chatTombstones?: PluginSelectionTombstones;
          inheritsProjectDefaults?: boolean;
          includeChatTombstones?: boolean;
        }
      | { draft: true }
      | undefined,
  ): Promise<{
    readonly selections: ChatTabPluginSelections;
    readonly preferences?: CodexHostExtension<'preferencesData'>;
  }>;
  loadCachedInventory(): Promise<{
    readonly entries: readonly InvocableInventoryEntry[];
  } | null>;
  matchInvocationEntry<
    T extends {
      invocationKey: string;
      kind: InvocableInventoryKind;
      name?: string;
      sourceName?: string;
    },
  >(
    token: string,
    entries: readonly T[],
  ): T | undefined;
  normalizeInvocationToken(
    text: string,
    entries: readonly {
      invocationKey: string;
      kind: InvocableInventoryKind;
      name?: string;
      sourceName?: string;
    }[],
  ): string;
  codexAggregateSkillInvocationNamesForRefs(
    skillRefs: readonly { sourceId: string; skillName: string }[],
    warnings?: string[],
  ): Map<string, string>;
  resolveEffectivePluginSelectionRefs(
    selections: ChatTabPluginSelections,
    warnings?: string[],
  ): Promise<{
    readonly skillRefs: readonly { sourceId: string; skillName: string }[];
  }>;
  resolvePlugins(
    selections: ChatTabPluginSelections,
    projectId: string,
    worktreeId: string,
    chatId: string,
    options?: Record<string, unknown>,
  ): Promise<CodexResolvedPluginsContract>;
}

export interface CodexCanopyToolDefinitionsCatalog {
  readonly descriptions: Record<string, string>;
  readonly schemas: Record<string, CodexJsonValue>;
  parseRespondToComment(args: unknown):
    | {
        readonly success: true;
        readonly data: {
          readonly threadId: string;
          readonly body: string;
          readonly resolve?: boolean;
        };
      }
    | { readonly success: false };
  parseGetReviewComments(args: unknown):
    | {
        readonly success: true;
        readonly data: { readonly threadId?: string };
      }
    | { readonly success: false };
  parseWatchCommand(args: unknown):
    | {
        readonly success: true;
        readonly data: {
          readonly command: string;
          readonly intervalSeconds: number;
          readonly maxAttempts: number;
          readonly [key: string]: unknown;
        };
      }
    | { readonly success: false };
}

export type CodexDynamicToolSpecContract =
  | {
      type: 'function';
      name: string;
      description: string;
      inputSchema: CodexJsonValue;
      deferLoading?: boolean;
    }
  | {
      type: 'namespace';
      name: string;
      description: string;
      tools: Array<{
        type: 'function';
        name: string;
        description: string;
        inputSchema: CodexJsonValue;
        deferLoading?: boolean;
      }>;
    };

export interface CodexDynamicToolCallResponseContract {
  contentItems: Array<
    | { type: 'inputText'; text: string }
    | { type: 'inputImage'; imageUrl: string }
    | { type: 'inputAudio'; audioUrl: string }
  >;
  success: boolean;
}

export interface CodexLedgerChatToolsSessionContract {
  systemPrompt(): string;
  assignmentHint(): Promise<string | undefined>;
  dispose(): void;
  [key: string]: unknown;
}

export interface CodexProviderHostToolsPort {
  getCanopyToolDefinitions(): CodexCanopyToolDefinitionsCatalog;
  readonly visualPreviewBudgets: {
    readonly codexResponseBytes: number;
    readonly codexTextBytes: number;
  };
  executeCanopyInjectedTool(
    canonicalKey: CodexHostExtension<'canopyInjectedToolKey', string>,
    rawArgs: unknown,
    runtime: CodexHostExtension<'canopyInjectedToolRuntime', object>,
    context?: CodexHostExtension<'canopyInjectedToolContext', object>,
  ): Promise<{
    readonly text: string;
    readonly isError?: boolean;
    readonly imageDataUrl?: string;
  }>;
  readonly sessionRuntime: {
    getFileCommentsInSession(options: {
      projectId: string;
      worktreeId: string;
      threadId?: string;
    }): Promise<{ ok: boolean; text: string; error?: string }>;
    loadGitPreferences(request: {
      type: 'branch-name' | 'pr-generation' | 'commit-message';
    }): Promise<string>;
    loadWorktreePipelineYaml(options: {
      projectId: string;
      worktreeId: string;
      pipelineId: string;
      repoId?: string;
      startLine?: number;
      endLine?: number;
      ranges?: { startLine: number; endLine?: number }[];
      pattern?: string;
      fixedString?: boolean;
      ignoreCase?: boolean;
      invertMatch?: boolean;
      context?: number;
      beforeContext?: number;
      afterContext?: number;
      maxMatches?: number;
    }): Promise<{ ok: boolean; text?: string; error?: string }>;
    loadWorktreeScriptOutput(options: {
      projectId: string;
      worktreeId: string;
      scriptId: string;
      repo?: string;
      maxLines?: number;
    }): Promise<{ found: boolean; lines: string[]; error?: string }>;
    readChatExcerpt(
      options: AgentChatTarget & { matchId: string },
    ): Promise<string>;
    readLocalMemory(options: {
      projectId: string;
      worktreeId: string;
      scope: 'user' | 'workspace';
      file: string;
    }): Promise<string>;
    respondToFileCommentInSession(options: {
      projectId: string;
      worktreeId: string;
      threadId: string;
      body: string;
      resolve: boolean;
    }): Promise<{
      ok: boolean;
      resolved: boolean;
      error?: string;
      store?: 'file' | 'review' | 'plan';
    }>;
    saveLocalMemory(
      options: AgentChatTarget & {
        text: string;
        scope: 'user' | 'workspace';
        invocationId?: string;
        provider: string;
        sessionId?: string;
      },
    ): Promise<string>;
    searchChats(
      options: AgentChatTarget & { query: string; limit: number },
    ): Promise<string>;
    searchLocalMemory(options: {
      projectId: string;
      worktreeId: string;
      query: string;
    }): Promise<string>;
  };
  buildAppAdvisorDynamicToolSpecs(options: {
    readonly includeLedger: boolean;
    readonly includeMemory: boolean;
    readonly includeDecision?: boolean;
    readonly includeWork?: boolean;
    readonly includeUiState: boolean;
    readonly includeShowFiles?: boolean;
    readonly toolSchemaProfile?: AiGatewayToolSchemaProfile;
  }): CodexDynamicToolSpecContract[];
  handleAppAdvisorDynamicToolCall(
    params: {
      threadId: string;
      turnId: string;
      callId: string;
      namespace: string | null;
      tool: string;
      arguments: CodexJsonValue;
    },
    runtime: NonNullable<AgentSessionOptions['appAdvisorRuntime']>,
    context?: CodexHostExtension<'appAdvisorToolContext'>,
  ): Promise<CodexDynamicToolCallResponseContract>;
  buildPipelineEditorDynamicToolSpecs(options: {
    readonly interfaceTools: readonly InterfaceToolName[];
    readonly scope?: {
      readonly projectId: string;
      readonly worktreeId: string;
    };
    readonly toolSchemaProfile?: AiGatewayToolSchemaProfile;
  }): CodexDynamicToolSpecContract[];
  handlePipelineEditorDynamicToolCall(
    params: {
      threadId: string;
      turnId: string;
      callId: string;
      namespace: string | null;
      tool: string;
      arguments: CodexJsonValue;
    },
    runtime: NonNullable<AgentSessionOptions['pipelineEditorRuntime']>,
    context?: { signal?: AbortSignal },
  ): Promise<CodexDynamicToolCallResponseContract>;
  requestShowFilesThroughLease(
    input: CodexHostExtension<'requestShowFilesInput', object>,
    options?: { signal?: AbortSignal },
  ): Promise<
    CodexHostExtension<
      'showFilesRendererResult',
      { opened: number; failed: number; files: object[] }
    >
  >;
  createShowVisualHost(input: {
    projectId: string;
    worktreeId: string;
    chatId: string;
    cwd: string;
  }): CodexHostExtension<'showVisualHost', object>;
  mayExposeLedgerTools(target: AgentChatTarget): boolean;
  resolveLedgerToolExposure(
    target: AgentChatTarget,
  ): Promise<{ container: LedgerContainer; containerCreatedAt: string } | null>;
  openLedgerChatTools(
    options: CodexHostExtension<
      'ledgerChatToolsSessionOptions',
      {
        target: AgentChatTarget;
        harness: 'codex';
        readSettings: () => {
          model: string | null;
          thinkingEffort: string | null;
          planMode: boolean;
        };
      }
    >,
  ): Promise<
    CodexHostExtension<
      'ledgerChatToolsSession',
      CodexLedgerChatToolsSessionContract | null
    >
  >;
  ledgerToolPromptFor(
    options: CodexHostExtension<
      'ledgerToolPromptOptions',
      {
        target: AgentChatTarget;
        scope: { container: LedgerContainer; containerCreatedAt: string };
        harness: 'codex';
      }
    >,
  ): string;
  buildLedgerPlanModeInstruction(
    harness: Exclude<AgentProviderType, 'ollama'>,
    toolNames?: CodexHostExtension<'ledgerToolNames'>,
  ): string;
  buildWorktreeInjectedToolPrompt(
    provider: Exclude<AgentProviderType, 'ollama'>,
    includeCodeGraphTools: boolean,
    includeSplitAgentTools: boolean,
    includeChatVisuals: boolean,
    includeDeferredTools?: boolean,
  ): string;
  authorizeInstalledItemUninstall(
    ...args: CodexHostExtension<
      'installedItemUninstallArgs',
      [
        approvalSession: unknown,
        request: unknown,
        context?: { toolUseId?: string; signal?: AbortSignal },
      ]
    >
  ): Promise<boolean>;
}

export interface CodexManagedDelegationSessionContract {
  readonly parent: {
    acknowledgeTool(
      callId: string,
      invocationId: string,
      turnId?: string,
    ): void;
    invokeCodex(
      toolName: string,
      rawArgs: unknown,
      context: {
        readonly callId: string;
        readonly turnId: string;
        readonly threadId: string;
        readonly signal?: AbortSignal;
      },
      interruptThreadId?: string,
      interruptTurnId?: string,
    ): Promise<{ readonly ok: boolean; readonly [key: string]: unknown }>;
    readonly [key: string]: unknown;
  };
  readonly codexTools: CodexDynamicToolSpecContract[];
  readonly activeCount: number;
  readonly systemPromptGuidance: string | undefined;
  ownsTool(toolName: string): boolean;
  setLedgerTools(runtime: unknown): void;
  observe(
    event: unknown,
    userMessageId: string | undefined,
    rootThreadId?: string,
  ): void;
  updatePolicy(mode: unknown): void;
  applyPolicyGuidance(text: string): string;
  retireTurn(): void;
  detach(): void;
  dispose?(): Promise<void> | void;
}

export interface CodexDelegationToolGroupContract {
  readonly specs: CodexDynamicToolSpecContract[];
  readonly policy: {
    readonly allowedTools: readonly {
      readonly namespace: string | null;
      readonly tool: string;
    }[];
    authorize(call: unknown, signal?: AbortSignal): Promise<boolean>;
    execute(
      call: unknown,
      signal?: AbortSignal,
    ): Promise<CodexDynamicToolCallResponseContract>;
  };
}

export interface CodexDelegationCommandSpoolsContract {
  acquire(key: string): Promise<{
    append(chunk: string): Promise<void>;
    read(): Promise<string>;
    discard(): Promise<void>;
  }>;
  close(): Promise<void>;
}

export interface CodexDelegationTranscriptRecorderContract {
  snapshot(): readonly AgentDelegationTranscriptItem[];
  take(): readonly AgentDelegationTranscriptItem[] | undefined;
  codex(value: { method: string; params: Record<string, unknown> }): void;
  readonly truncated: boolean;
  readonly limitExceeded: boolean;
}

export interface CodexDelegationChildNormalizerContract<TChange = unknown> {
  acknowledge(changes: readonly TChange[]): void;
  settleTurn(settlement: {
    threadId: string;
    turnId?: string;
    kind: 'completed' | 'interrupted' | 'failed';
  }): Promise<readonly TChange[]>;
  codex(event: object): Promise<readonly TChange[]> | readonly TChange[];
  finish(): Promise<readonly TChange[]>;
  close(): Promise<void>;
}

export interface CodexProviderHostDelegationPort {
  managedDelegationEnabled(options: AgentSessionOptions): boolean;
  loadDelegationService(): Promise<{
    createManagedDelegationSession: (options: {
      readonly harness: 'codex';
      readonly sessionKey: string;
      readonly currentOptions: () => AgentSessionOptions;
      readonly currentTurn: () => string | undefined;
      readonly currentMessage?: () => string | undefined;
      readonly interfacePort: AgentSessionHostInterfacePort;
      readonly onActivityChange?: (count: number) => void;
      readonly onTranscript?: (
        delegation: AgentDelegationTranscript,
        options?: { readonly replay?: true },
      ) => void;
    }) => Promise<
      CodexHostExtension<
        'managedDelegationSession',
        CodexManagedDelegationSessionContract
      >
    >;
  }>;
  delegateAppToolGuidance(
    appTools: CodexHostExtension<'delegateCanopyTools', object> | undefined,
    harness: 'codex',
  ): string;
  childDelegationGuidance(parent: DelegationParent | undefined): string;
  createCodexDelegateTools(
    options: CodexHostExtension<
      'codexDelegateToolsOptions',
      {
        threadId: string;
        delegation?: object;
        appTools?: object;
        ledger?: object;
        authorizeLedger?: (
          tool: string,
          readOnly: boolean,
          callId: string,
          signal?: AbortSignal,
        ) => Promise<boolean>;
      }
    >,
  ): CodexHostExtension<
    'codexDelegateToolGroup',
    CodexDelegationToolGroupContract | undefined
  >;
  createDefaultCommandOutputSpools(): CodexDelegationCommandSpoolsContract;
  childLedgerGuidance(
    ledger: CodexHostExtension<'childLedgerTools', object> | undefined,
  ): string;
  readonly retainChildLedgerTools: CodexHostExtension<
    'childLedgerRetention',
    <C, T>(
      context: C,
      delegation: object | undefined,
      open: ((context: C) => Promise<T | undefined>) | undefined,
    ) => Promise<T | undefined>
  >;
  createDelegationChildNormalizer(
    agentBlockId: string,
    options?: {
      now?: () => number;
      spools?: CodexDelegationCommandSpoolsContract;
      onStorageFailure?: (error: unknown) => void;
      onDiagnostic?: (info: {
        kind: 'closed-segment-events';
        segment: string;
        count: number;
      }) => void;
    },
  ): CodexDelegationChildNormalizerContract<DelegationTranscriptChange>;
  createDelegationTranscriptRecorder(
    limits?: Readonly<{ items: number; itemBytes: number; totalBytes: number }>,
  ): CodexDelegationTranscriptRecorderContract;
  readonly delegationStreamPreviewLimits: Readonly<{
    items: number;
    itemBytes: number;
    totalBytes: number;
  }>;
  readonly codexDelegationReadOnlyProfile: string;
  readonly codexDelegationWriteProfile: string;
  buildCodexDelegationPermissionProfiles(options: {
    platform?: NodeJS.Platform;
    cwd: string;
    writePaths?: readonly string[];
    readRoots?: readonly string[];
    gitRoots?: readonly string[];
    gitPrivateRoots?: readonly string[];
    runtimeRoots?: readonly string[];
    toolchainReadRoots?: readonly string[];
    temporaryDirectory?: string;
  }): Record<string, CodexJsonValue | undefined>;
}

/**
 * Full host port required by the Codex provider runtime in
 * `@canopy/desktop-shared/node/agent/providers/codex/*`.
 */
export interface CodexProviderHostPort {
  /** Whether the host app is packaged (replaces direct `electron` `app.isPackaged`). */
  readonly isPackaged: () => boolean;
  /**
   * Ensures host-specific CodexRuntimeService hooks (client info, resource monitor, diagnostics) are configured.
   * Desktop hosts configure these at module-load time via a side-effect import in the host adapter; callers
   * invoke this to signal they need hooks in place before execution begins.
   */
  readonly ensureRuntimeHostHooksConfigured: () => void;
  readonly paths: CodexProviderHostPathsPort;
  readonly logging: CodexProviderHostLoggingPort;
  readonly workerContext: CodexProviderHostWorkerContextPort;
  readonly ollama: CodexProviderHostOllamaPort;
  readonly accountProxy: CodexProviderHostAccountProxyPort;
  readonly aiCredits: CodexProviderHostAiCreditsPort;
  readonly auth: CodexProviderHostAuthPort;
  readonly modelGatewayAndRouting: CodexProviderHostModelGatewayAndRoutingPort;
  readonly approvalsAndMcp: CodexProviderHostApprovalsAndMcpPort;
  readonly secrets: CodexProviderHostSecretsPort;
  readonly workOwner: CodexProviderHostWorkOwnerPort;
  readonly workspaceAndChat: CodexProviderHostWorkspaceAndChatPort;
  readonly observabilityAndTracking: CodexProviderHostObservabilityPort;
  readonly plugins: CodexProviderHostPluginsPort;
  readonly tools: CodexProviderHostToolsPort;
  readonly delegation: CodexProviderHostDelegationPort;
}

export type CodexProviderHostPortConcrete = CodexHostExtension<
  'codexProviderHostPort',
  CodexProviderHostPort
>;

export class CodexProviderHostPortNotConfiguredError extends Error {
  constructor() {
    super('No agent host has configured its CodexProviderHostPort.');
    this.name = 'CodexProviderHostPortNotConfiguredError';
  }
}

export class CodexProviderHostPortAlreadyConfiguredError extends Error {
  constructor() {
    super('Another agent host already configured its CodexProviderHostPort.');
    this.name = 'CodexProviderHostPortAlreadyConfiguredError';
  }
}

declare global {
  var __canopyCodexProviderHostPortTestResolver:
    | (() => CodexProviderHostPort)
    | undefined;
}

let configuredPort: CodexProviderHostPort | undefined;
let configuredByTestResolver = false;
let testPortResolver: (() => CodexProviderHostPort) | undefined;
let testPortResolverDisabled = false;

function activeTestPortResolver(): (() => CodexProviderHostPort) | undefined {
  if (testPortResolverDisabled) return undefined;
  return (
    testPortResolver ?? globalThis.__canopyCodexProviderHostPortTestResolver
  );
}

export function configureCodexProviderHostPort(
  port: CodexProviderHostPort,
): void {
  if (configuredPort && configuredPort !== port && !configuredByTestResolver) {
    throw new CodexProviderHostPortAlreadyConfiguredError();
  }
  configuredPort = port;
  configuredByTestResolver = false;
}

export function hasCodexProviderHostPort(): boolean {
  return configuredPort !== undefined;
}

export function codexProviderHostPort(): CodexProviderHostPort {
  if (configuredPort) return configuredPort;
  const resolver = activeTestPortResolver();
  if (resolver) {
    const resolved = resolver();
    configuredPort = resolved;
    configuredByTestResolver = true;
    return resolved;
  }
  throw new CodexProviderHostPortNotConfiguredError();
}

export function setCodexProviderHostPortTestResolver(
  resolver: (() => CodexProviderHostPort) | undefined,
): void {
  testPortResolver = resolver;
  testPortResolverDisabled = false;
  globalThis.__canopyCodexProviderHostPortTestResolver = resolver;
}

export function resetCodexProviderHostPortForTests(): void {
  configuredPort = undefined;
  configuredByTestResolver = false;
  testPortResolver = undefined;
  testPortResolverDisabled = true;
}

export type {
  AgentChatTarget,
  AgentDelegationTranscript,
  AgentModelConfig,
  AgentProviderType,
  AiCreditsRoutingState,
  AiGatewayToolSchemaProfile,
  ApprovalMode,
  AssistantMode,
  ChatModel,
  ChatTabPluginSelections,
  CodexAccountModelAccessFailure,
  CodexSpeed,
  InterfaceToolName,
  ModelHarness,
  PluginSelectionTombstones,
  WorkOwner,
};
