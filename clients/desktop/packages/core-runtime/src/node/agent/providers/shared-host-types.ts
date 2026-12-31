import type { BotChatAddress } from '@canopy/agent-transcript/chat-state/bot-discovery';
import type { ProjectChatAddress } from '@canopy/agent-transcript/chat-state/project-discovery';
import type { AgentProviderType } from '@canopy/protocol/agent-providers';
import type { McpCapabilityIdentity } from '@canopy/protocol/canopy-core';
import type {
  ApprovalMode,
  ApprovalRule,
} from '@canopy/protocol/approval-policy';
import type {
  AgentDelegationTranscript,
  AgentDelegationTranscriptItem,
  ManagedDelegationSurface,
} from '@canopy/protocol/delegation';
import type { ManagedDelegationMode } from '@canopy/protocol/delegation/discovery';
import type {
  ChatTabPluginSelections,
  PluginSelectionTombstones,
} from '@canopy/protocol/plugins/selections';
import type { WorkspaceType } from '@canopy/protocol/workspace-type';

import type {
  AgentChatTarget,
  AgentProvider,
  AgentSessionHostInterfacePort,
  AgentSessionInterfacePort,
  AgentSessionOptions,
} from '../session/types';

export interface AgentProviderHostExtensionRegistry {
  readonly __hostExtensionBrand?: never;
}

export type ProviderHostType<K extends string> =
  K extends keyof AgentProviderHostExtensionRegistry
    ? AgentProviderHostExtensionRegistry[K]
    : never;

export type ProviderHostTypesLoaded =
  AgentProviderHostExtensionRegistry extends { readonly hostTypesLoaded: true }
    ? true
    : false;

export type AssertProviderHostTypesLoaded<Loaded extends true> = Loaded;

export interface ProviderToolTextResult {
  text: string;
  isError?: boolean;
  imageDataUrl?: string;
}

export type ProviderInheritedPluginBinding =
  ProviderHostType<'inheritedPluginBinding'>;

export type ProviderHostOptional<K extends string> =
  | ProviderHostType<K>
  | undefined;

export type ProviderHostNullable<K extends string> = ProviderHostType<K> | null;

export type ProviderHostMaybePromise<K extends string> =
  | ProviderHostType<K>
  | Promise<ProviderHostType<K>>;

export type ProviderHostNullablePromise<K extends string> = Promise<
  ProviderHostType<K>
> | null;

export type WorkerProviderHarness = NonNullable<
  AgentSessionOptions['executionHarness']
>;

export interface WorkerProviderRuntime {
  readonly harness: WorkerProviderHarness;
  providerFor(
    providerType: AgentProviderType,
    interfacePort: AgentSessionInterfacePort,
  ): Promise<AgentProvider>;
}

export interface AgentWorkerContextSnapshot {
  readonly kind: 'turn' | 'subagent';
  readonly runId: string;
}

export interface ProviderHostLoggingPort {
  info(message: string, context?: unknown): void;
  warn(message: string, context?: unknown): void;
  error(message: string, context?: unknown): void;
}

export interface ProviderApprovalOutcome {
  decision: 'allow' | 'deny';
  message?: string;
  stopTurn?: boolean;
  grantedByModeChange?: true;
}

export interface ProviderApprovalCheckDisplay {
  signal?: AbortSignal;
  onAwaitingUser?: () => void;
  title: string;
  description?: string;
  details: ProviderHostType<'approvalRequestDetails'>;
  suggestedTarget?: ProviderHostType<'approvalRuleTarget'>;
  toolUseId?: string;
  subagentId?: string;
}

export interface ProviderApprovalSessionHandle {
  check(
    check: ProviderHostType<'approvalCheck'>,
    display: ProviderApprovalCheckDisplay,
  ): Promise<ProviderApprovalOutcome>;
  evaluate?(
    check: ProviderHostType<'approvalCheck'>,
  ): Promise<'allow' | 'prompt' | 'deny'>;
  setMode(mode: ApprovalMode): void;
  policyContextKey?(): string;
  fileWriteNarrowingInFlight?(): boolean;
  reevaluatePendingApprovals(
    mode: ApprovalMode,
    previousMode?: ApprovalMode,
  ): Promise<void>;
  invalidatePending?(): void;
  botModeToolRefusal(
    tool: string,
    input: unknown,
  ): Promise<string | null> | null;
  dispose(): void;
}

export interface ProviderCursorMcpToolCallInput {
  readonly server: string;
  readonly tool: string;
  readonly args: unknown;
}

export interface ProviderAuthorizeCursorMcpToolContext {
  readonly approval: ProviderApprovalSessionHandle;
  readonly toolCallId: string;
  readonly cwd: string;
  readonly planMode?: boolean;
  readonly mode?: 'default' | 'app-advisor' | 'pipeline-editor';
  readonly providerLabel?: 'Cursor' | 'Copilot' | 'OpenCode' | 'Antigravity';
  readonly toolSurface?: ProviderHostType<'cursorCanopyToolSurface'>;
  readonly managedToolNames?: readonly string[];
  readonly signal: AbortSignal;
}

export type ProviderAuthorizeCursorMcpTool = (
  call: ProviderCursorMcpToolCallInput,
  context: ProviderAuthorizeCursorMcpToolContext,
) => Promise<ProviderApprovalOutcome>;

export interface ProviderClaudeApprovalRequirement {
  readonly check: ProviderHostType<'approvalCheck'>;
  readonly details: ProviderHostType<'approvalRequestDetails'>;
  readonly suggestedTarget?: ProviderHostType<'approvalRuleTarget'>;
  readonly failClosedReason?: string;
  readonly additionalRequirements?: ReadonlyArray<{
    readonly check: ProviderHostType<'approvalCheck'>;
    readonly details: ProviderHostType<'approvalRequestDetails'>;
    readonly suggestedTarget?: ProviderHostType<'approvalRuleTarget'>;
  }>;
}

export interface ProviderClaudeApprovalAdapterPort {
  approvalCheckForClaudeTool(
    toolName: string,
    input: Record<string, unknown>,
    cwd: string,
  ): ProviderClaudeApprovalRequirement;
  guardMappedReadPath(
    normalized: ProviderClaudeApprovalRequirement,
    rawPaths: readonly unknown[],
  ): ProviderClaudeApprovalRequirement;
}

export interface ProviderManagedDelegationSession {
  readonly harness: string;
  readonly tools: readonly {
    name: string;
    description: string;
    inputSchema: object;
  }[];
  readonly mcpTools: {
    name: string;
    description: string;
    inputSchema: ProviderHostType<'jsonValue'>;
  }[];
  readonly systemPromptGuidance: string | undefined;
  readonly parent: {
    invokeCursor(
      toolName: string,
      rawArgs: unknown,
      context?: { callId?: string; turnId?: string },
    ): Promise<{ readonly ok: boolean; readonly [key: string]: unknown }>;
  };
  observe(
    event: unknown,
    userMessageId: string | undefined,
    rootThreadId?: string,
  ): void;
  updatePolicy(mode: ManagedDelegationMode): void;
  applyPolicyGuidance(text: string): string;
  retireTurn(): void;
  detach(): void;
}

export interface ProviderCreateManagedDelegationSessionOptions {
  harness: 'antigravity' | 'copilot' | 'cursor' | 'opencode';
  sessionKey: string;
  currentOptions: () => AgentSessionOptions;
  currentTurn: () => string | undefined;
  currentMessage?: () => string | undefined;
  interfacePort: AgentSessionHostInterfacePort;
  onActivityChange?: (count: number) => void;
  onTranscript?: (
    delegation: AgentDelegationTranscript,
    options?: { readonly replay?: true },
  ) => void;
}

export interface ProviderDelegateCanopyTool {
  readonly key: ProviderHostType<'canopyInjectedToolKey'>;
  readonly name: string;
  readonly codexName: string;
  readonly description: string;
  readonly inputSchema: ProviderHostType<'jsonValue'>;
  readonly readOnly: boolean;
}

export interface ProviderDelegateCanopyToolCallContext {
  readonly callId: string;
  readonly signal?: AbortSignal;
}

export interface ProviderDelegateCanopyTools {
  readonly tools: readonly ProviderDelegateCanopyTool[];
  readonly isolated: boolean;
  readonly rootAddress: ProjectChatAddress | BotChatAddress;
  readonly surface: ManagedDelegationSurface;
  toolForClaudeName(name: string): ProviderDelegateCanopyTool | undefined;
  toolForCodexName(name: string): ProviderDelegateCanopyTool | undefined;
  authorize(
    tool: ProviderDelegateCanopyTool,
    context: ProviderDelegateCanopyToolCallContext,
  ): Promise<boolean>;
  run(
    tool: ProviderDelegateCanopyTool,
    input: unknown,
    context: ProviderDelegateCanopyToolCallContext,
  ): Promise<ProviderToolTextResult>;
  execute(
    tool: ProviderDelegateCanopyTool,
    input: unknown,
    context: ProviderDelegateCanopyToolCallContext,
  ): Promise<ProviderToolTextResult>;
}

export interface ProviderChildLedgerTools {
  execute(
    key: ProviderHostType<'ledgerToolKey'>,
    rawArgs: unknown,
    invocation?: ProviderHostType<'ledgerToolInvocation'>,
  ): Promise<ProviderToolTextResult>;
  systemPrompt(): string;
  dispose(): void;
  readonly delegationFeed?: unknown;
}

export interface ProviderDelegationNativePolicy {
  readonly cwd: string;
  readonly readRoots: readonly string[];
  capabilityInstructions(): string;
  instructions(harness?: 'claude' | 'codex'): string;
  hasLiveAuthority(): Promise<boolean>;
  authorize(
    name: string,
    input: unknown,
    callId: string,
    isGrant?: boolean,
    requestSignal?: AbortSignal,
  ): Promise<boolean>;
  canUseMcp(
    server: string,
    tool: string,
    signal?: AbortSignal,
  ): Promise<boolean>;
  authorizeAppTool(
    server: string,
    tool: string,
    readOnly: boolean,
    callId: string,
    signal?: AbortSignal,
  ): Promise<boolean>;
}

export interface ProviderDelegationChildNormalizer {
  patch(
    value: unknown,
  ): Promise<readonly ProviderHostType<'delegationTranscriptChange'>[]>;
  finish(): Promise<readonly ProviderHostType<'delegationTranscriptChange'>[]>;
  acknowledge(
    changes: readonly ProviderHostType<'delegationTranscriptChange'>[],
  ): void;
}

export interface ProviderDelegationTranscriptRecorder {
  truncated: boolean;
  limitExceeded: boolean;
  cursor(value: unknown): void;
  take(): readonly AgentDelegationTranscriptItem[] | undefined;
}

export interface ProviderDelegationStreamPreviewLimits {
  readonly items: number;
  readonly itemBytes: number;
  readonly totalBytes: number;
}

export interface ProviderStdioMcpRouteInput {
  readonly ownerId: string;
  readonly routeKey: string;
  readonly command: string;
  readonly args: string[];
  readonly cwd: string;
  readonly baseEnv: Record<string, string>;
  readonly env?: Record<string, string>;
}

export interface ProviderToolListPage {
  readonly cursor?: string;
  readonly result: unknown;
  readonly reader?: string;
  readonly failed?: boolean;
  readonly closed?: boolean;
  readonly requested?: boolean;
  readonly ticket?: unknown;
}

export interface ProviderProxiedToolListPage extends ProviderToolListPage {
  readonly proxyUrl: string;
  readonly grant?: number;
}

export interface ProviderStdioMcpRouteOptions {
  readonly signal: AbortSignal;
  readonly toolCallGate: (call: {
    readonly toolName: string;
    readonly arguments: unknown;
    readonly signal: AbortSignal;
  }) => Promise<boolean | { refusal: string }>;
  readonly toolListTransform?: (page: ProviderToolListPage) => unknown;
  readonly toolCallTransform?: (call: {
    readonly toolName: string;
    readonly arguments: unknown;
  }) => ProviderHostMaybePromise<'mcpToolCallTranslation'>;
}

export interface ProviderStdioMcpRouteResult {
  readonly command: string;
  readonly args: string[];
}

export interface ProviderStdioMcpBroker {
  registerStdioMcpRoute(
    input: ProviderStdioMcpRouteInput,
    options: ProviderStdioMcpRouteOptions,
  ): Promise<ProviderStdioMcpRouteResult>;
  revokeStdioMcpRoutes(ownerId: string): Promise<void>;
}

export interface ProviderCanopyWorktreeSessionRoute {
  readonly sessionKey: string;
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
  readonly chatTurn: boolean;
  readonly sdkSessionId: string;
  readonly authToken: string;
  readonly createdAt: number;
  readonly hookHandler: (payload: unknown) => unknown;
  readonly managedDelegation?: {
    readonly exclusive?: boolean;
    readonly tools: readonly {
      readonly name: string;
      readonly description: string;
      readonly inputSchema: ProviderHostType<'jsonValue'>;
    }[];
    readonly invoke: (
      name: string,
      args: unknown,
      transport?: {
        readonly requestId?: string;
        readonly signal?: AbortSignal;
      },
    ) => Promise<{ text: string; isError?: boolean }>;
  };
  readonly authorizeToolCall?: (
    key: ProviderHostType<'canopyRouteToolKey'>,
    args: Record<string, unknown>,
    call?: { readonly requestId?: string; readonly signal?: AbortSignal },
  ) => Promise<boolean>;
  readonly onAwaitingUser?: () => void;
  readonly nativeToolResultDelivery?: (receipt: {
    readonly requestId: string;
    readonly toolUseId: string;
    readonly result: unknown;
  }) => void;
  readonly turnSignal?: AbortSignal;
  readonly assistantMode?: AgentSessionOptions['assistantMode'];
  readonly toolSurface?: ProviderHostType<'cursorCanopyToolSurface'>;
  readonly secretRequests?: boolean;
  readonly getApprovalMode?: () => ApprovalMode;
  readonly cwd?: string;
  readonly repoId?: string;
  readonly codeGraphToolsAdvertised?: boolean;
  readonly ledgerTools?: ProviderHostType<'ledgerChatToolsSession'>;
  readonly autoArchiveAvailable?: true;
  readonly interfaceTools?: AgentSessionOptions['interfaceTools'];
  readonly automationRun?: { readonly automationId: string };
  readonly appAdvisorRuntime?: AgentSessionOptions['appAdvisorRuntime'];
  readonly pipelineEditorRuntime?: AgentSessionOptions['pipelineEditorRuntime'];
  readonly model?: AgentSessionOptions['model'];
  readonly providerType?: AgentProviderType;
  readonly supportsPreviewImages?: boolean;
  readonly pluginSelections?: ChatTabPluginSelections;
  readonly deferredToolsAllowed?: boolean;
}

export interface ProviderMcpHttpProxyService {
  ensureStarted(port?: number): Promise<void>;
  registerRoute(
    registration: ProviderHostType<'mcpProxyRouteRegistration'>,
  ): Promise<string>;
  unregisterRoute(routeId: string): void;
  unregisterRoutesForSession(sessionId: string): void;
  getProxyUrl(routeId: string): string;
  getMcpCapabilityDigests(
    mcpServers: Record<string, unknown>,
  ): Record<string, string>;
  getCanopyCapabilityDefinitions(sessionKey: string): {
    main: readonly ProviderHostType<'canopyRouteTool'>[];
    ui: readonly ProviderHostType<'canopyRouteTool'>[];
  };
  registerCanopyWorktreeSessionRoute(
    route: ProviderCanopyWorktreeSessionRoute,
  ): Promise<string>;
  unregisterCanopyWorktreeSessionRoute(sessionKey: string): void;
  getCanopyWorktreeMcpUrl(sessionKey: string): string;
  getCanopyWorktreeUiMcpUrl(sessionKey: string): string;
  getCanopyWorktreeRouteAccess?(sessionKey: string): {
    readonly mainAuthorization: string;
    readonly uiAuthorization: string;
    readonly servesActions: boolean;
  };
  isSessionProxyUrl(sessionId: string, url: string): boolean;
  hasUnconfirmedSessionPost(sessionId: string): boolean;
  hasPendingSessionPosts(sessionId: string): boolean;
  setSessionToolCallGate(
    sessionId: string,
    gate: (call: {
      readonly proxyUrl: string;
      readonly tool: string;
      readonly args: unknown;
      readonly requestId?: string;
      readonly signal?: AbortSignal;
      readonly mayHaveDispatched?: () => boolean;
    }) => Promise<boolean | { refusal: string }>,
  ): void;
  setSessionToolCallTransform(
    sessionId: string,
    transform: (call: {
      readonly proxyUrl: string;
      readonly preflight?: boolean;
      readonly tool: string;
      readonly args: unknown;
      readonly visibleTools?: ReadonlyMap<string, string>;
      readonly grant?: number;
    }) => ProviderHostMaybePromise<'mcpToolCallTranslation'>,
  ): void;
  setSessionToolListTransform(
    sessionId: string,
    transform: (page: ProviderProxiedToolListPage) => unknown,
  ): void;
}

export interface ProviderAttentionTracker {
  mark(signal: {
    readonly projectId: string;
    readonly worktreeId: string;
    readonly chatId: string;
    readonly state: 'needs_input' | 'blocked';
    readonly reason: ProviderHostType<'telemetryAttentionReason'>;
    readonly sourceId?: string;
    readonly detail?: string;
  }): void;
}

export interface ProviderTurnVisualLedger {
  record(toolUseId: string): void;
  forget(toolUseId: string): void;
  close(): void;
}

export interface ProviderTranscriptContext {
  prompt: string;
  attachmentPaths: string[];
}

export interface ProviderTranscriptForkContext {
  prompt(
    profile: string,
    sessionId: string,
    userMessageId?: string,
  ): Promise<string>;
  context(
    profile: string,
    sessionId: string,
    userMessageId?: string,
  ): Promise<ProviderTranscriptContext>;
  delivered(profile: string, sessionId: string): Promise<void>;
  promptAccepted?(): void;
}

export interface ProviderDeferredToolsReloadCoordinator {
  markToolResultDelivered(
    scope: ProviderHostType<'deferredToolsReloadScopeKey'>,
    toolUseId: string,
  ): boolean;
  markOpenCodeResultDelivered(
    scope: ProviderHostType<'deferredToolsReloadScopeKey'>,
    requestId: string,
  ): boolean;
}

export type ProviderChatPluginOverlayOptions =
  | boolean
  | {
      chatTombstones?: PluginSelectionTombstones;
      inheritsProjectDefaults?: boolean;
      includeChatTombstones?: boolean;
      draft?: never;
    }
  | { draft: true }
  | undefined;

export interface ProviderResolvedEffectiveChatPluginContext {
  readonly selections: ChatTabPluginSelections;
  readonly preferences?: ProviderHostType<'preferencesData'>;
  readonly chatTombstones?: PluginSelectionTombstones;
  readonly defaultsUnread?: true;
  readonly untouchedAppPlugins?: ReadonlySet<string>;
}

export interface ProviderResolvePluginsOptions {
  readonly mcpHttpProxyService?: Pick<
    ProviderMcpHttpProxyService,
    'ensureStarted' | 'registerRoute' | 'unregisterRoute' | 'getProxyUrl'
  >;
  readonly [key: string]: unknown;
}

export interface ProviderResolvedPlugins {
  readonly inheritedPluginBindings?: readonly ProviderInheritedPluginBinding[];
  readonly sdkPlugins: { type: 'local'; path: string }[];
  readonly skillPluginDir: string | null;
  readonly mcpServers: Record<string, unknown>;
  readonly mcpServerBindings: Record<string, { readonly displayName: string }>;
  readonly mcpCapabilityIdentities?: Record<
    string,
    readonly McpCapabilityIdentity[]
  >;
  readonly warnings: string[];
  readonly cursorNotices: string[];
  readonly cursorCapabilities: ProviderHostType<'cursorCapabilityProjection'>;
}

export interface ProviderWorkspaceRepoEntry {
  readonly repoId: string;
  readonly repoName: string;
  readonly repoPath: string;
}

export interface ProviderWorktreeTargetIds {
  readonly projectId: string;
  readonly worktreeId: string;
}

export type ProviderChatScope = AgentChatTarget;

export interface ProviderLocalMemoryPolicy {
  readonly kind: 'unscoped' | 'bot' | 'blocked' | 'scoped';
  readonly workspaceId?: string;
  readonly privateMemory?: boolean;
  readonly botId?: string;
}

export interface ProviderApprovalSessionInput {
  sessionKey: string;
  projectId: string;
  policyProjectId?: string;
  worktreeId: string;
  chatId: string;
  chatTurn: boolean;
  provider: AgentProviderType;
  workspaceRoot: string;
  mode: ApprovalMode;
  sessionRules: ApprovalRule[];
  onAwaitingUser?: () => void;
  promptTimeoutMs?: number;
  trackChatTurn?: boolean;
  getTurnUserMessageId?: () => string | undefined;
  isContinuation?: () => boolean;
}

export interface ProviderInterfaceAdapterPort {
  createApprovalSession(
    interfacePort: AgentSessionHostInterfacePort,
    input: ProviderApprovalSessionInput,
  ): ProviderApprovalSessionHandle;
  requestUserAnswers(
    interfacePort: AgentSessionHostInterfacePort,
    request: {
      projectId: string;
      worktreeId: string;
      chatId: string;
      sessionKey: string;
      questions: ProviderHostType<'mcpQuestion'>[];
      toolUseId?: string;
      providerType?: AgentProviderType;
      model?: AgentSessionOptions['model'];
      onAwaitingUser?: () => void;
      askUserTimeoutMs?: number;
      onRequestCreated?: (requestId: string) => void;
      signal?: AbortSignal;
      personOnly?: boolean;
    },
  ): Promise<ProviderHostType<'mcpQuestionAnswer'>[]>;
  presentPlanExit(
    interfacePort: AgentSessionHostInterfacePort,
    event: ProviderHostType<'planExitRequestEvent'>,
  ): void;
}

export interface ProviderDelegationHostCommon {
  managedDelegationEnabled(opts: AgentSessionOptions): boolean;
  createManagedDelegationSession(
    options: ProviderCreateManagedDelegationSessionOptions,
  ): Promise<ProviderManagedDelegationSession>;
  delegateAppToolGuidance(
    appTools: ProviderDelegateCanopyTools | undefined,
    harness: 'antigravity' | 'copilot' | 'cursor' | 'opencode',
  ): string;
  childDelegationGuidance(delegation: unknown): string;
  createChildNormalizer(
    blockId: string,
    options?: {
      readonly onStorageFailure?: (error: unknown) => void;
      readonly onDiagnostic?: (diagnostic: {
        kind: 'closed-segment-events';
        segment: string;
        count: number;
      }) => void;
    },
  ): ProviderDelegationChildNormalizer;
  createTranscriptRecorder(
    limits?: ProviderDelegationStreamPreviewLimits,
  ): ProviderDelegationTranscriptRecorder;
  readonly streamPreviewLimits: ProviderDelegationStreamPreviewLimits;
}

export type { WorkspaceType };
