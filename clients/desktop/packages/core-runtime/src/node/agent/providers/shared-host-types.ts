/*
 * Shared host-port contract types for moved agent provider runtimes
 * (CAN-9909, Lane 3 PR 6).
 *
 * Core-runtime stays free of provider SDKs, Electron, and desktop-shared
 * runtime code. Higher layers (`packages/desktop-shared/src/node/agent/providers/host-type-augmentations.ts`)
 * augment `AgentProviderHostExtensionRegistry` with concrete desktop-shared /
 * execution-engine / SDK types where needed.
 */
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

/**
 * Module-augmentation registry allowing `@canopy/desktop-shared` provider
 * implementations and Electron host adapters to refine non-core types without
 * importing desktop-shared or provider SDKs into `@canopy/core-runtime`.
 */
export interface AgentProviderHostExtensionRegistry {
  readonly __hostExtensionBrand?: never;
}

/**
 * The host-refined type registered under `K`. Fails closed: without the host
 * augmentation (`host-type-augmentations.ts` in desktop-shared) every slot is
 * `never`, so code that builds or reads one stops compiling instead of
 * silently widening to `unknown`.
 */
export type ProviderHostType<K extends string> =
  K extends keyof AgentProviderHostExtensionRegistry
    ? AgentProviderHostExtensionRegistry[K]
    : never;

/**
 * `true` once a host augmentation has registered its concrete types (it sets
 * the `hostTypesLoaded` slot); `false` in a compilation unit without one.
 */
export type ProviderHostTypesLoaded =
  AgentProviderHostExtensionRegistry extends { readonly hostTypesLoaded: true }
    ? true
    : false;

/**
 * Compile-time assertion that the host augmentation is part of this
 * compilation unit: `AssertProviderHostTypesLoaded<ProviderHostTypesLoaded>`
 * does not compile when it is missing.
 */
export type AssertProviderHostTypesLoaded<Loaded extends true> = Loaded;

/** Text result of an injected Canopy tool call. */
export interface ProviderToolTextResult {
  text: string;
  isError?: boolean;
  imageDataUrl?: string;
}

/** Opaque binding of a plugin inherited into a delegate (resolved by the host). */
export type ProviderInheritedPluginBinding =
  ProviderHostType<'inheritedPluginBinding'>;

/** `T | undefined` for a host-augmented type (unions with the `never` fallback trip no-redundant-type-constituents). */
export type ProviderHostOptional<K extends string> =
  | ProviderHostType<K>
  | undefined;

/** `T | null` for a host-augmented type. */
export type ProviderHostNullable<K extends string> = ProviderHostType<K> | null;

/** `Promise<T> | T` for a host-augmented type. */
export type ProviderHostMaybePromise<K extends string> =
  | ProviderHostType<K>
  | Promise<ProviderHostType<K>>;

/** `Promise<T> | null` for a host-augmented type. */
export type ProviderHostNullablePromise<K extends string> = Promise<
  ProviderHostType<K>
> | null;

export type WorkerProviderHarness = NonNullable<
  AgentSessionOptions['executionHarness']
>;

export interface WorkerProviderRuntime {
  readonly harness: WorkerProviderHarness;
  /** Asserts an agent worker context; resolves the provider for `providerType`. */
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
  /** Re-runs the policy for each prompt on screen under the widened `mode`. */
  reevaluatePendingApprovals(
    mode: ApprovalMode,
    previousMode?: ApprovalMode,
  ): Promise<void>;
  /** Invalidates prompt work owned by a cancelled turn without ending the session. */
  invalidatePending?(): void;
  /** The Bot mode refusal for one Claude-shaped call (CAN-10173), or null. */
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

/**
 * One `tools/list` page (or a list notice) handed to a session's transform;
 * the shape the stdio broker and the HTTP proxy both relay.
 */
export interface ProviderToolListPage {
  readonly cursor?: string;
  readonly result: unknown;
  /** The client's MCP session, when the server assigned one. */
  readonly reader?: string;
  /** The list ended without a page; the return value is ignored. */
  readonly failed?: boolean;
  /** With `failed`: the reader's MCP session ended. */
  readonly closed?: boolean;
  /** The list request is being forwarded; returns its ticket. */
  readonly requested?: boolean;
  /** The ticket issued for the request this page or failure answers. */
  readonly ticket?: unknown;
}

export interface ProviderProxiedToolListPage extends ProviderToolListPage {
  readonly proxyUrl: string;
  /** The route's grant generation when the request was sent. */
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

/**
 * Exact Canopy tool route a provider registers for its session's injected
 * tools. No index signature: a misspelled or unknown field (an approval or
 * secret gate the host never reads) must not compile.
 */
export interface ProviderCanopyWorktreeSessionRoute {
  readonly sessionKey: string;
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
  /**
   * True only when the route serves a real chat tab's turns, so the Bot
   * mode gate reads the Bots that started each turn (CAN-10162 C4). False
   * for a route whose chat id is not a tab's own turn (a pipeline editor, a
   * delegate runner). Required, so no registration leaves it to a default.
   */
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
  /** Host-only receipt preparation before writing a native provider's tool result. */
  readonly nativeToolResultDelivery?: (receipt: {
    readonly requestId: string;
    readonly toolUseId: string;
    readonly result: unknown;
  }) => void;
  /** Owning native turn lifetime. Host-only and never restored from disk. */
  readonly turnSignal?: AbortSignal;
  readonly assistantMode?: AgentSessionOptions['assistantMode'];
  readonly toolSurface?: ProviderHostType<'cursorCanopyToolSurface'>;
  /** RequestSecrets / RunWithSecrets on an interactive root chat only. */
  readonly secretRequests?: boolean;
  /** The chat's live approval mode, for RequestSecrets' Full-access path. */
  readonly getApprovalMode?: () => ApprovalMode;
  readonly cwd?: string;
  readonly repoId?: string;
  /** Immutable Code Graph advertisement decision captured at route creation. */
  readonly codeGraphToolsAdvertised?: boolean;
  /** Host-only Ledger tool runtime; present only when the session passed the Ledger exposure gate. */
  readonly ledgerTools?: ProviderHostType<'ledgerChatToolsSession'>;
  /** The route's chat may use SetAutoArchive (CAN-6014). */
  readonly autoArchiveAvailable?: true;
  /** Interface tools bound at route creation (CAN-4131). Absent means none. */
  readonly interfaceTools?: AgentSessionOptions['interfaceTools'];
  /** CAN-8019: the automation whose republish grant this turn holds. */
  readonly automationRun?: { readonly automationId: string };
  readonly appAdvisorRuntime?: AgentSessionOptions['appAdvisorRuntime'];
  readonly pipelineEditorRuntime?: AgentSessionOptions['pipelineEditorRuntime'];
  readonly model?: AgentSessionOptions['model'];
  readonly providerType?: AgentProviderType;
  /** Live host capability for the selected model. */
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
      /** False only after the proxy conclusively refused to forward this POST. */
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
}

/** Options the host's plugin resolver reads; unnamed keys pass through untouched. */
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
  /** Provenance for every `mcpServers` entry bound to a connection, by name. */
  readonly mcpServerBindings: Record<string, { readonly displayName: string }>;
  readonly mcpCapabilityIdentities?: Record<
    string,
    readonly McpCapabilityIdentity[]
  >;
  readonly mcpAuthTargets?: Record<
    string,
    { serverId: string; configId: string }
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

/**
 * Exact input of a provider's approval session. No index signature: a
 * misspelled field (`promptTimeoutMS`) must not compile, since the host reads
 * these fields to decide fail-closed deadlines and turn bookkeeping.
 */
export interface ProviderApprovalSessionInput {
  sessionKey: string;
  projectId: string;
  /** Workspace whose persisted approval rules govern a cross-surface action. */
  policyProjectId?: string;
  worktreeId: string;
  chatId: string;
  /**
   * Required: true only when the session runs a real chat tab's turns
   * (CAN-10162 C4). Only such a session's calls outside a Bot's project are
   * decided by the Bots that started the turn; pipeline steps, workers,
   * helpers and the pipeline editor pass false. A derived session (a
   * delegate) copies its creator's value.
   */
  chatTurn: boolean;
  provider: AgentProviderType;
  workspaceRoot: string;
  mode: ApprovalMode;
  /** Seeded from the tab; mutated in place on session-scope grants. */
  sessionRules: ApprovalRule[];
  onAwaitingUser?: () => void;
  /** Optional fail-closed deadline for hosts with a shorter outer timeout. */
  promptTimeoutMs?: number;
  /** Non-chat approval surfaces have no persisted turn timer to pause. */
  trackChatTurn?: boolean;
  /** Read synchronously at check entry, before policy or receipt IO. */
  getTurnUserMessageId?: () => string | undefined;
  /** A follow-up provider prompt in the same chat turn can reuse invocation IDs. */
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
