/*
 * What the Claude session asks of the process that hosts it (CAN-9909, Lane 3
 * PR 4b). Type-only: Electron main answers it from its own services in
 * `agent-host-adapters/desktop-claude-runtime-host.ts`, and the session reaches
 * it only through `./session-host`. Members are grouped by the main subsystem
 * behind them. Each carries only the shape the session reads; the session still
 * runs in main's process, so nothing here is a callback across processes.
 */
import type {
  SDKMessage,
  SDKUserMessage,
  SettingSource,
  SpawnOptions,
  SpawnedProcess,
} from '@anthropic-ai/claude-agent-sdk';
import type { InvocableInventoryEntry } from '@canopy/agent-transcript/chat-state/invocable-inventory';
import type {
  AgentChatTarget,
  AgentSessionOptions,
  ChatContextUsageBreakdown,
  SessionExecutionObservabilityIngest,
  UsageLimitedChatEntry,
} from '@canopy/core-runtime/node/agent/session';
import type {
  ProviderCanopyWorktreeSessionRoute,
  ProviderChatPluginOverlayOptions,
  ProviderManagedDelegationSession,
  ProviderResolvedEffectiveChatPluginContext,
} from '@canopy/core-runtime/node/agent/providers/shared';
import type {
  CodexAiCreditsAttributionContract,
  CodexAiCreditsRoutingAttempt,
  CodexAiCreditsRoutingContext,
  CodexAiCreditsRoutingDecision,
  CodexOrgGatewayCredentialResult,
  CodexProviderAccountIdentity,
  CodexSkillUsageTrackerContract,
} from '@canopy/core-runtime/node/agent/providers/codex';
import type { ModelGatewayIndex } from '@canopy/desktop-shared/lib/org-model-gateway';
import type { ClaudeModAdmissionContext } from '@canopy/desktop-shared/node/claude/claude-mod-admission-launch';
import type {
  AgentProviderType,
  AiCreditsRoutingState,
  ApprovalMode,
  ChatTabPluginSelections,
  PlanExitRequestEvent,
  PreferencesData,
  SlashCommandData,
  TrackedPlanData,
} from '@canopy/desktop-shared/types';
import type { AgentFailureAccountScope } from '@canopy/execution-engine/agent-failures';
import type { AccountChangeResumeReason } from '@canopy/execution-engine/execution-types';
import type {
  LedgerChatSettings,
  LedgerChatTarget,
  LedgerChatToolsSession,
} from '@canopy/execution-engine/node/ledger-tools/runtime';
import type { SkippedClaudeMod } from '@canopy/protocol/claude-mods/admission';
import type {
  GatewayModelEntry,
  WorkOwner,
} from '@canopy/protocol/llm-gateway';
import type { WorkspaceType } from '@canopy/protocol/workspace-type';
import type { PendingSystemInstruction } from '@canopy/agent-transcript/chat-state/types';
import type { AgentDelegationTranscript } from '@canopy/protocol/delegation';
import type { AgentAuditContextUsage } from '@canopy/protocol/observability';
import type {
  TelemetryAttentionReason,
  TelemetryAttentionState,
} from '@canopy/protocol/telemetry';
import type { DelegationParent } from '@canopy/desktop-shared/node/delegation/parent';
import type {
  AgentInterfacePort,
  ApprovalSessionHandle,
} from '../codex/host-bridge';

export type { AgentInterfacePort, ApprovalSessionHandle };
export type { LedgerChatSettings, LedgerChatTarget, LedgerChatToolsSession };

/** A main-side value the session only hands back to the host. */
export interface ClaudeHostPassThrough {
  readonly [key: string]: unknown;
}

/**
 * Host-refined types (the pattern of `CodexProviderHostExtensionRegistry`).
 * Electron main's adapter augments this registry with its own types, so its
 * implementation is checked against main's exact shapes without casts. Without
 * the augmentation (desktop-shared's own build) each slot is its structural
 * fallback below.
 */
export interface ClaudeSessionHostExtensionRegistry {
  readonly __claudeSessionHostExtensionBrand?: never;
}

export type ClaudeHostType<
  K extends string,
  Fallback,
> = K extends keyof ClaudeSessionHostExtensionRegistry
  ? ClaudeSessionHostExtensionRegistry[K]
  : Fallback;

/** Env for a Claude child that a gateway or the AI credits proxy serves. */
export type ClaudeHostEnv = Record<string, string>;

export interface ClaudeAmbientSecretEnv {
  /** Launch environment additions: the stub path, never a value. */
  readonly env: Readonly<Record<string, string>>;
  dispose(): Promise<void>;
}

export interface ClaudeAccountProxySessionRoute {
  readonly env: Readonly<Record<string, string>>;
  readonly accountKey: string;
}

export interface ClaudeHostedProcessOwner {
  sessionKey: string;
  sessionInstanceId?: string;
  delegationId?: string;
  isRegistered?: () => boolean;
  recordDiagnostic(diagnostic: ClaudeHostedProcessDiagnostic): void;
}

export type ClaudeHostedProcessDiagnostic =
  | { kind: 'claude_process_started'; pid: number }
  | {
      kind: 'claude_process_exited';
      pid: number;
      exitCode: number | null;
      signal: NodeJS.Signals | null;
      uptimeMs: number;
    }
  | { kind: 'claude_process_untracked'; pid?: number; uptimeMs?: number };

export interface ClaudeHostedProcessContext {
  sessionKey: string;
  sessionInstanceId?: string;
  delegationId?: string;
  providerType: 'claude' | 'ollama' | 'unknown';
}

export interface ClaudeResolvedPlugins {
  readonly claudeModAdmission?: {
    settings?: { enabledPlugins?: Record<string, false> };
    skippedMods: readonly SkippedClaudeMod[];
  };
  readonly sdkPlugins: { type: 'local'; path: string }[];
  readonly mcpServers: Record<string, unknown>;
  readonly warnings: string[];
}

export interface ClaudeResolvePluginsOptions {
  readonly purpose: 'claude-session';
  readonly cwd?: string;
  readonly settingSources?: readonly SettingSource[];
  readonly claudeModAdmissionContext?: ClaudeModAdmissionContext;
  readonly installExternalPlugins?: boolean;
  readonly enableHttpMcpProxy?: boolean;
  readonly mcpHttpProxyService?: ClaudeMcpHttpProxyService;
  readonly sessionId?: string;
  readonly packageOverlay?: unknown;
  readonly preferences?: PreferencesData;
  readonly [key: string]: unknown;
}

/**
 * The MCP proxy routes a Claude session registers. The route's tool runtime
 * and delegation members are main's shapes (`CanopyWorktreeSessionRoute`); the
 * session builds them and the host takes them as they are.
 */
export interface ClaudeMcpHttpProxyService {
  unregisterRoutesForSession(sessionId: string): void;
  unregisterCanopyWorktreeSessionRoute(sessionKey: string): void;
  getCanopyWorktreeMcpUrl(sessionKey: string): string;
  getCanopyWorktreeUiMcpUrl(sessionKey: string): string;
  registerCanopyWorktreeSessionRoute(
    route: Pick<
      ProviderCanopyWorktreeSessionRoute,
      | 'sessionKey'
      | 'projectId'
      | 'worktreeId'
      | 'chatId'
      | 'chatTurn'
      | 'sdkSessionId'
      | 'authToken'
      | 'createdAt'
      | 'hookHandler'
    > &
      ClaudeHostPassThrough,
  ): Promise<string>;
}

export type ClaudeSkillUsageTracker = CodexSkillUsageTrackerContract;

/** When a provider's quota was last observed (main's quota state). */
export interface ClaudeQuotaObservation {
  readonly startedAt: number;
}

export interface ClaudeAttentionTracker {
  mark(signal: {
    readonly projectId: string;
    readonly worktreeId: string;
    readonly chatId: string;
    readonly state: Extract<TelemetryAttentionState, 'needs_input' | 'blocked'>;
    readonly reason: TelemetryAttentionReason;
    readonly sourceId?: string;
    readonly detail?: string;
  }): void;
  clear(
    projectId: string,
    worktreeId: string,
    chatId: string,
    sourceId?: string,
  ): void;
}

export interface ClaudeExecutionObservabilityIngest extends Pick<
  SessionExecutionObservabilityIngest,
  'beginClaudeQuery' | 'endClaudeQuery'
> {
  recordSessionDiagnostic(record: object): void;
  observeChatEvent(
    projectId: string,
    worktreeId: string,
    chatId: string,
    event: Record<string, unknown>,
  ): void;
}

export type ClaudeManagedDelegationSession = Omit<
  ProviderManagedDelegationSession,
  'parent' | 'harness'
> & {
  readonly parent: DelegationParent;
  bareClaudeName(toolName: string): string;
  ownsTool(toolName: string): boolean;
  setLedgerTools(runtime: LedgerChatToolsSession | undefined): void;
};

export interface ClaudeCreateManagedDelegationSessionOptions {
  harness: 'claude';
  sessionKey: string;
  interfacePort: AgentInterfacePort;
  currentOptions: () => AgentSessionOptions;
  currentTurn: () => string | undefined;
  currentMessage?: () => string | undefined;
  onActivityChange?: (count: number) => void;
  onTranscript?: (
    delegation: AgentDelegationTranscript,
    options?: { readonly replay?: true },
  ) => void;
}

export type ClaudeUsageLimitedEntryInput = Omit<
  UsageLimitedChatEntry,
  'workspaceName' | 'chatTitle' | 'workspaceType'
> & {
  workspaceName?: string;
  chatTitle?: string;
  workspaceType?: WorkspaceType;
  resumeReason?: AccountChangeResumeReason;
};

export interface ClaudeCodeGraphOrientationScope {
  projectId: string;
  worktreeId: string;
  chatId: string;
  cwd: string;
  turn: object;
}

export interface ClaudeCodeGraphToolCall {
  toolUseId?: string;
  rebuildsGraph: boolean;
  answeredBuildAt: number | null;
}

export interface ClaudeChatScope {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

/** Billing: AI credits, org gateways, quota and native provider auth. */
export interface ClaudeSessionHostBillingPort {
  buildClaudeProxyEnv(
    entry: GatewayModelEntry,
    cskToken: string,
    cloudBaseUrl: string,
    attribution?: CodexAiCreditsAttributionContract,
    options?: { guestPrincipal?: boolean },
  ): ClaudeHostEnv;
  buildBrokeredOrgGatewayClaudeEnv(
    entry: GatewayModelEntry,
    sessionId: string,
    requestBaseUrl: string,
    attribution?: CodexAiCreditsAttributionContract,
    trackGatewayTurn?: boolean,
  ): Promise<ClaudeHostEnv>;
  resolveSessionAiCreditsAttribution(
    session: AgentSessionOptions,
  ): Promise<CodexAiCreditsAttributionContract>;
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
  emitAiCreditsNoBillingSource(
    emit: (data: unknown) => void | Promise<void>,
    provider: AgentProviderType,
  ): void | Promise<void>;
  getAiCreditsRoutingContext(
    options?:
      | { readonly owner?: WorkOwner; readonly forceRefresh?: boolean }
      | boolean,
  ): Promise<CodexAiCreditsRoutingContext | null>;
  hasUserSuppliedProviderCredential(
    provider: 'claude' | 'codex',
    workspaceId?: string,
  ): boolean;
  isAiCreditsChosenOverAccountProxy(
    aiCreditsRouting: AiCreditsRoutingState | undefined,
    subscriptionBillingOverride?: boolean,
  ): boolean;
  resolveAiCreditsRoutingDecision(
    storedAiCreditsRouting: AiCreditsRoutingState | undefined,
    provider: AgentProviderType,
    isNativelyAuthenticated: () => Promise<boolean>,
    subscriptionBillingOverride?: boolean,
  ): Promise<CodexAiCreditsRoutingDecision>;
  routingAttemptOf(
    decision: CodexAiCreditsRoutingDecision,
  ): CodexAiCreditsRoutingAttempt | null;
  resolveOrgGatewayCredential(
    entry: GatewayModelEntry,
    owner: WorkOwner | undefined,
  ): Promise<CodexOrgGatewayCredentialResult>;
  markOrgGatewayCredentialRejected(
    organizationId: string,
    status: 401 | 403,
    credentialVersion?: string,
    expectedAccountId?: string,
  ): Promise<void>;
  checkModelGatewayRoute(
    modelId: string | undefined,
    owner: WorkOwner | undefined,
  ): Promise<{ ok: true; orgRoute: boolean } | { ok: false; message: string }>;
  getCurrentModelGatewayIndex(): ModelGatewayIndex;
  getMockLlmOrigin(): string | null;
  detectAiCreditsNoBillingSource(value: unknown): boolean;
  startQuotaObservation(startedAt?: number): ClaudeQuotaObservation;
  markProviderQuotaReached(
    provider: AgentProviderType,
    resetsAt: number | undefined,
    observation: ClaudeQuotaObservation,
  ): void;
  isProviderNativelyAuthenticated(
    provider: 'claude' | 'codex',
    reason: string,
  ): Promise<boolean>;
  isProviderNativelyAuthenticatedBeforeRefusal(
    provider: 'claude' | 'codex',
    reason: string,
  ): Promise<boolean>;
  isProviderNativelyAuthenticatedForRouting(
    provider: 'claude' | 'codex',
    reason: string,
  ): Promise<boolean>;
  refreshProviderAuthAfterNativeFailure(
    provider: 'claude' | 'codex',
    nowMs?: number,
  ): boolean;
  peekProviderAccountIdentity(
    provider: 'claude' | 'codex',
  ): CodexProviderAccountIdentity | null;
  resolveAccountProxySessionRoute(options: {
    readonly harness: 'claude';
    readonly model: string | undefined;
    readonly sessionId: string;
    readonly requiredConnectionId?: string;
    readonly signal?: AbortSignal;
    readonly resolveWorkOwner: () => Promise<WorkOwner | undefined>;
  }): Promise<ClaudeAccountProxySessionRoute | null>;
  watchAccountProxySwitches(
    sessionId: string,
    emit: (event: unknown) => void | Promise<void>,
  ): () => void;
  captureSessionWorkOwner(session: AgentSessionOptions): void;
  resolveSessionWorkOwner(
    session: AgentSessionOptions,
  ): Promise<WorkOwner | undefined>;
}

/** Usage limits, retries, attention and observability. */
export interface ClaudeSessionHostObservabilityPort {
  logError(message: string, error: unknown): void;
  recordChatEventDropped(
    drop: ClaudeHostType<'chatEventDrop', ClaudeHostPassThrough>,
  ): void;
  recordUsageLimitedChat(entry: UsageLimitedChatEntry): Promise<void>;
  buildUsageLimitedEntry(
    input: ClaudeUsageLimitedEntryInput,
  ): UsageLimitedChatEntry;
  buildAccountProxyUsageLimitedEntry(
    input: ClaudeUsageLimitedEntryInput,
    event: unknown,
  ): UsageLimitedChatEntry | null;
  classifyAccountChangeResume(
    provider: AgentProviderType,
    event: unknown,
    accountScope: AgentFailureAccountScope,
  ): { reason: AccountChangeResumeReason; resetsAt?: number } | null;
  resolveWorkspaceRecordingSnapshot(
    workspaceId: string,
  ): Promise<{ name: string; type?: WorkspaceType }>;
  noteChatSessionEvent(
    target: ClaudeChatScope,
    provider: AgentProviderType,
    eventData: unknown,
  ): { kind: 'non_retryable_failure'; detail?: string } | null;
  getAttentionTracker(): ClaudeAttentionTracker;
  getExecutionObservabilityIngest(): ClaudeExecutionObservabilityIngest;
  captureClaudeContextSnapshot(options: {
    summary: Promise<ChatContextUsageBreakdown | null>;
    includeCategories: boolean;
    endTokens?: number;
    userMessageId?: string;
    onSnapshot: (event: {
      type: 'canopy_context_snapshot';
      userMessageId?: string;
      context: AgentAuditContextUsage;
    }) => void;
  }): void;
  claudeContextEndTokens(usage: unknown): number | undefined;
}

/** Plugins, MCP routes, approvals and the Canopy tool runtime. */
export interface ClaudeSessionHostToolsPort {
  resolvePlugins(
    rawSelections: ChatTabPluginSelections,
    projectId: string,
    worktreeId: string,
    chatId: string,
    options?: ClaudeHostType<
      'resolvePluginsOptions',
      ClaudeResolvePluginsOptions
    >,
  ): Promise<ClaudeResolvedPlugins>;
  resolveEffectiveChatPluginContext(
    localSelections: ChatTabPluginSelections | undefined,
    target: AgentChatTarget,
    overlay: ProviderChatPluginOverlayOptions,
  ): Promise<
    Omit<ProviderResolvedEffectiveChatPluginContext, 'preferences'> & {
      readonly preferences?: PreferencesData;
    }
  >;
  loadCachedInventory(): Promise<{
    readonly entries: readonly InvocableInventoryEntry[];
  } | null>;
  normalizeInvocationToken(
    text: string,
    entries: readonly InvocableInventoryEntry[],
  ): string;
  /** A session's skill usage tracker, feeding main's one skill-share nudge state. */
  createSkillUsageTracker(origin: AgentChatTarget): ClaudeSkillUsageTracker;
  getMcpHttpProxyService(): ClaudeHostType<
    'mcpHttpProxyService',
    ClaudeMcpHttpProxyService
  >;
  rejectAllPendingMcpRequestsForSession(sessionKey: string): void;
  mayExposeLedgerTools(target: LedgerChatTarget): boolean;
  openLedgerChatTools(
    options: ClaudeHostType<
      'ledgerChatToolsOptions',
      {
        target: LedgerChatTarget;
        harness: 'claude';
        toolNames?: unknown;
        readSettings: () => LedgerChatSettings;
      }
    >,
  ): Promise<LedgerChatToolsSession | null>;
  ambientTurnClaudeToolRefusal(
    chat: ClaudeChatScope,
    turnUserMessageId: string | undefined,
    toolName: string,
    toolInput: unknown,
  ): string | null;
  /**
   * Bot modes (CAN-10155): the refusal for a Bot chat's tool call its mode
   * doesn't allow, or null to proceed. Null at once for other chats. The
   * chat's ids let its turn's origins apply (CAN-10162).
   */
  botModeToolRefusal(
    chat: {
      readonly projectId: string;
      readonly worktreeId: string;
      readonly chatId: string;
      /** The session's declaration (CAN-10162 C4), as its route's. */
      readonly chatTurn: boolean;
      readonly cwd?: string;
      /** The tool use's id: a held call becomes a request (CAN-10415). */
      readonly toolUseId?: string;
    },
    toolName: string,
    toolInput: unknown,
  ): Promise<string | null> | null;
  managedDelegationEnabled(options: AgentSessionOptions): boolean;
  createManagedDelegationSession(
    options: ClaudeCreateManagedDelegationSessionOptions,
  ): Promise<ClaudeManagedDelegationSession>;
}

/** Workspace, code graph, plans, preferences and secrets. */
export interface ClaudeSessionHostWorkspacePort {
  isCodeGraphAvailableForWorkspace(workspaceId: string): boolean;
  buildCodeGraphAvailabilityPrompt(
    projectId: string,
    worktreeId: string,
    availability?: { liveAvailable: boolean; toolsAdvertised: boolean },
  ): string | undefined;
  readonly codeGraph: {
    readonly steeringContext: string;
    buildPreToolUseContext(input: {
      toolName: string;
      toolInput: Record<string, unknown>;
      cwd: string;
      graphAvailable: boolean;
      customSourceExtensions?: readonly string[];
    }): string | undefined;
    isBuildToolName(toolName: string): boolean;
    isPostToolUse(hookEventName: string, toolName: unknown): boolean;
    isToolName(toolName: string): boolean;
    loadConfiguredSourceExtensions(scope: {
      projectId: string;
      worktreeId: string;
    }): Promise<readonly string[]>;
    beginToolCall(
      scope: ClaudeCodeGraphOrientationScope,
      toolUseId: string,
      toolName?: string,
    ): Promise<void>;
    isOrientationCurrent(
      scope: ClaudeCodeGraphOrientationScope,
    ): Promise<boolean>;
    readToolAnswer(toolResponse: unknown): {
      failed: boolean;
      lastBuildAt: number | null;
    };
    recordOrientation(
      scope: ClaudeCodeGraphOrientationScope,
      call?: ClaudeCodeGraphToolCall,
    ): Promise<void>;
  };
  buildPlanFileSystemInstruction(options: {
    projectId: string;
    worktreeId: string;
    planId: string;
    purpose?: 'authored-plan' | 'active-plan';
    viewedRevisionNumber?: number;
    flush?: boolean;
    canWrite?: () => boolean;
    skipEdited?: boolean;
    revisionNumber?: number;
  }): Promise<PendingSystemInstruction | null>;
  commitPendingPlanExit(event: PlanExitRequestEvent): Promise<void>;
  /** Plan-mode plans: the chat tab read and main's plan-mode plan writer. */
  readonly trackedPlans: {
    readChatTabsFile(
      projectId: string,
      worktreeId: string,
      selection: { chatIds: string[] },
    ): Promise<{
      tabs: ReadonlyArray<{
        id: string;
        planMode?: boolean;
        trackedPlanSource?: string;
        trackedPlanReviewStatus?: string;
        trackedPlanId?: string;
        latestRevisionNumber?: number;
      }>;
    }>;
    createTrackedPlan(input: {
      projectId: string;
      worktreeId: string;
      source: 'claude' | 'ollama';
      content: string;
      reviewStatus: 'pending';
      chatId: string;
      initiationSource: 'user';
    }): Promise<TrackedPlanData>;
    updateTrackedPlan(input: {
      projectId: string;
      worktreeId: string;
      planId: string;
      content: string;
      source: 'claude' | 'ollama';
      reviewStatus: 'pending';
      approvedAt: null;
      dismissedAt: null;
      chatId: string;
      initiationSource: 'user';
    }): Promise<TrackedPlanData | null | undefined>;
  };
  addSessionSlashCommands(
    chat: ClaudeChatScope,
    names: readonly string[],
    describe: () => Promise<readonly SlashCommandData[]>,
  ): Promise<void>;
  bindInMemoryAttachments(
    binding: ClaudeHostType<'workflowTurnAttachments', unknown>,
    turnId: string | undefined,
    refs: ClaudeHostType<
      'workflowAttachmentRefs',
      readonly unknown[] | undefined
    >,
  ): void;
  readLatestPreferencesFile(): Promise<PreferencesData>;
  readLocalMemoryEnabledPreference(): Promise<boolean>;
  secretFileReadRedirect(
    filePath: unknown,
    cwd: string | undefined,
  ): Promise<string | null>;
  ambientSecretDenyRules(): string[];
  ambientSecretModeChanged(scope: ClaudeChatScope): Promise<void>;
  openClaudeAmbientSecretEnv(input: {
    scope: ClaudeChatScope;
    getApprovalMode: () => ApprovalMode;
    inheritedEnvFile?: string;
  }): Promise<ClaudeAmbientSecretEnv | null>;
}

/** The Claude CLI child, hosted off main's thread (utilityProcess adapter). */
export interface ClaudeSessionHostProcessPort {
  spawnClaudeCodeProcessOffMain(
    options: SpawnOptions,
    owner?: ClaudeHostedProcessOwner,
  ): SpawnedProcess;
  withholdClaudeProcessStdoutCreditUntil(
    process: SpawnedProcess,
    settlement: PromiseLike<unknown>,
    inFlightLimitBytes?: number,
  ): void;
  recordHostedClaudeProcessDiagnostic(
    context: ClaudeHostedProcessContext,
    diagnostic: ClaudeHostedProcessDiagnostic,
  ): void;
  createE2eClaudeQueryWithPrelude<
    TQuery extends AsyncGenerator<SDKMessage, void>,
  >(input: {
    scope: ClaudeChatScope;
    prompt: AsyncIterable<SDKUserMessage>;
    createQuery: (prompt: AsyncIterable<SDKUserMessage>) => TQuery;
  }): TQuery;
  /** Records the Mods a Claude session wrote once the user consents. */
  admitClaudeSessionMods(
    claudeConfigDir: string,
    sessionId: string,
    acceptedEpoch: number,
  ): Promise<void>;
}

/** What the Claude session asks of its host, by main subsystem. */
export interface ClaudeSessionHostPort {
  readonly billing: ClaudeSessionHostBillingPort;
  readonly observability: ClaudeSessionHostObservabilityPort;
  readonly tools: ClaudeSessionHostToolsPort;
  readonly workspace: ClaudeSessionHostWorkspacePort;
  readonly process: ClaudeSessionHostProcessPort;
}

/*
 * Query members the session calls that the SDK ships without types for. Kept
 * here, in a module the session always loads, so every program that compiles
 * the session sees them.
 */
declare module '@anthropic-ai/claude-agent-sdk' {
  interface Query {
    applyFlagSettings(settings: Record<string, unknown>): Promise<void>;
    /** A raw control request, such as a Mod surface `ui_*` request. */
    request(request: Record<string, unknown>): Promise<unknown>;
    /**
     * Answers the CLI's `ui_*` requests to a client that named them in
     * `ui_attach.answers`; `undefined` removes the host. Each method gets the
     * request without its `subtype`, and its result is the response.
     */
    setUiHost(
      host:
        | Partial<
            Record<
              | 'copy'
              | 'promptRead'
              | 'promptFill'
              | 'promptPaint'
              | 'promptSuggest'
              | 'readSelection',
              (
                request: Record<string, unknown>,
                options: { readonly signal: AbortSignal },
              ) => Promise<Record<string, unknown>>
            >
          >
        | undefined,
    ): void;
  }
}
