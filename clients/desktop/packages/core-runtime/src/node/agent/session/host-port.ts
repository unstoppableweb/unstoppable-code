/*
 * What the session core asks of the host process (CAN-9909, Lane 3 PR 3).
 *
 * Electron main composes this port in `canopy-runtime/desktop-runtime.ts`
 * (backed by main's services and Lane 2's `ChatTurnFrameSink`). A daemon agent
 * host composes it from its own services and host-request adapters. Session
 * core modules in `@canopy/desktop-shared/node/agent/session/*` never import
 * `electron` or anything from `apps/desktop-app`.
 */
import type { ModelHarness } from '@canopy/agent-transcript/chat-state/model-harnesses';
import type {
  AiCreditsRoutingState,
  ChatSendMessageRequest,
} from '@canopy/agent-transcript/chat-state/types';
import type { AgentModelConfig } from '@canopy/protocol/agent-model-config';
import type { AgentProviderType } from '@canopy/protocol/agent-providers';
import type {
  ApprovalMode,
  ApprovalRule,
} from '@canopy/protocol/approval-policy';
import type { CodexSpeed } from '@canopy/protocol/automations';
import type { WorkerAgentHelperKind } from '@canopy/protocol/canopy-core';
import type { ChatModel } from '@canopy/protocol/chat-models';
import type { WorkOwner } from '@canopy/protocol/llm-gateway';
import type {
  AgentAuditModelSource,
  AgentTranscriptInjectedPrompt,
} from '@canopy/protocol/observability';
import type { ChatTabPluginSelections } from '@canopy/protocol/plugins/selections';
import type { ThinkingLevel } from '@canopy/protocol/thinking';

import type {
  ChatTurnFrame,
  ChatTurnFrameIngestResult,
  ChatTurnFrameSink,
} from '../../chat/host/turn-frames';
import type {
  AgentChatTarget,
  AgentProvider,
  AgentSessionHostInterfacePort,
  ChatContextUsageBreakdown,
  HelperUsage,
  SessionStopCause,
  StopBackgroundTaskOutcome,
  UsageLimitedChatEntry,
} from './types';

export type SessionJsonValue =
  | string
  | number
  | boolean
  | null
  | SessionJsonValue[]
  | { [key: string]: SessionJsonValue | undefined };

export interface SessionProviderRunGeneration {
  readonly scope: AgentChatTarget;
}

export interface SessionProviderRunDescriptor {
  readonly provider: 'codex';
  readonly phase: 'running' | 'late';
  readonly generation: SessionProviderRunGeneration;
  readonly threadId: string;
  readonly turnId: string;
  readonly executionUserMessageId: string;
  readonly origin: 'dispatched' | 'provider_owned';
  readonly item?: { readonly id: string; readonly type: string };
}

export type SessionProviderRunClassification =
  | { kind: 'ordinary'; reason: string; run?: SessionProviderRunDescriptor }
  | {
      kind: 'transcript_only';
      reason: string;
      run: SessionProviderRunDescriptor;
    }
  | { kind: 'reject'; reason: string };

export interface SessionTurnOwnershipSnapshot {
  readonly scope: AgentChatTarget;
  readonly dispatchOwners: readonly unknown[];
  readonly shouldHoldWake: boolean;
  readonly receipt?: {
    readonly state: {
      readonly current?: { readonly userMessageId?: string };
      readonly lastEnded?: { readonly userMessageId?: string };
    };
  };
}

export interface SessionTurnOwnershipPort {
  isBound(): boolean;
  getSnapshot(scope: AgentChatTarget): SessionTurnOwnershipSnapshot;
  subscribe(
    listener: (snapshot: SessionTurnOwnershipSnapshot) => void,
  ): () => void;
}

export interface SessionSecretStorageBackstop {
  apply(event: unknown): {
    readonly events: readonly unknown[];
    readonly refused?: string;
  };
}

export type SessionDiagnosticKind =
  | 'session_registered'
  | 'session_unregistered'
  | 'session_replaced'
  | 'session_recreate_deferred'
  | 'message_queued'
  | 'turn_active'
  | 'turn_idle'
  | 'phase_slow'
  | 'ingestion_lag'
  | 'chat_event_dropped'
  | 'model_policy_refused'
  | 'provider_contract_unknown_event'
  | 'provider_contract_gate_missing'
  | 'provider_harness_version';

export interface SessionHostDiagnosticRecord {
  version: 1;
  timestamp: string;
  kind: SessionDiagnosticKind;
  sessionKey: string;
  projectId: string;
  worktreeId: string;
  chatId: string;
  providerType: AgentProviderType | 'cursor' | 'unknown';
  sessionInstanceId?: string;
  executionHarness?: ModelHarness;
  model?: ChatModel;
  turnActive?: boolean;
  turnCount?: number;
  pendingMessageCount?: number;
  activeBackgroundTaskCount?: number;
  lastEventType?: string;
  lastActivityAt?: number;
  phase?: string;
  elapsedMs?: number;
  changedOptions?: string[];
  recreateReasons?: string[];
  turnUserMessageId?: string;
  outcome?: 'entered' | 'drained' | 'aborted';
  lagMs?: number;
  peakLagMs?: number;
  episodeMs?: number;
  thresholdMs?: number;
  source?: 'provider' | 'receipt';
  admissionLatencyP50Ms?: number;
  admissionLatencyP95Ms?: number;
  admissionSampleCount?: number;
  admissionReceiptSampleCount?: number;
  admissionWindowMs?: number;
  backlogDepth?: number;
  backlogPeakDepth?: number;
  backlogOldestAgeMs?: number;
  eventType?: string;
  eventTurnUserMessageId?: string;
  providerThreadId?: string;
  providerTurnId?: string;
  chatEventDropGate?: SessionChatEventDropGate;
  chatEventDropReason?: string;
  providerContractEvent?: string;
  providerHarnessVersion?: string;
}

export interface SessionExecutionObservabilityIngest {
  recordSessionDiagnostic(record: SessionHostDiagnosticRecord): void;
  setChatTurnAccountProxyRouted(sessionKey: string, routed: boolean): void;
  interruptMatchingEntries(prefix: string): void;
  updateObservedTask(
    taskKey: string,
    update: {
      model?: string;
      sdkSessionId?: string;
      attempt?: number;
      aiCreditsRouted?: boolean;
      provider?: AgentProviderType;
      modelSource?: AgentAuditModelSource;
      executionHarness?: ModelHarness;
      serviceTier?: string;
    },
  ): void;
  finalizeObservedTask(
    taskKey: string,
    status: 'success' | 'failure' | 'cancelled',
    reason?: string,
  ): void;
  seedTranscript(
    taskKey: string,
    records: {
      provider: AgentProviderType;
      originalText: string;
      submittedText: string;
      planMode: boolean;
      attachments?: string[];
      injectedPrompts?: AgentTranscriptInjectedPrompt[];
    },
  ): void;
  appendTranscriptRecord(taskKey: string, record: unknown): void;
  observeClaudeEvent(
    taskKey: string,
    event: Record<string, unknown>,
    provider: 'claude' | 'ollama',
  ): void;
  beginClaudeQuery(
    queryId: string,
    input?: { sessionId: string; fork: boolean },
  ): void;
  endClaudeQuery(queryId: string): void;
}

export interface SessionObservabilityService {
  recordSessionDiagnostic(record: SessionHostDiagnosticRecord): void;
}

export type SessionChatEventDropGate =
  | 'router_stamp_mismatch'
  | 'router_no_route'
  | 'router_stale_codex_root_error'
  | 'router_deferred_tools_suppressed'
  | 'turn_root_refused'
  | 'turn_revival_refused'
  | 'worktree_turn_ineligible'
  | 'claude_prelude_without_turn'
  | 'codex_root_completion_stale'
  | 'codex_root_output_stale'
  | 'canonical_admission_rejected'
  | 'agent_secret_redaction_unavailable';

export interface SessionChatEventDrop {
  projectId: string;
  worktreeId: string;
  chatId: string;
  providerType?: AgentProviderType | 'cursor' | 'unknown';
  gate: SessionChatEventDropGate;
  reason: string;
  data: unknown;
  turnUserMessageId?: string;
  providerThreadId?: string;
  providerTurnId?: string;
  nowMs?: number;
}

export interface SessionChatDispatchParkedOutcome {
  readonly kind: 'parked';
  readonly dispatchOwner: symbol;
  readonly operationEpoch: number;
  readonly blockedByTurnId: string;
  readonly receiptGeneration: number;
  readonly promptCommitted: boolean;
}

export interface SessionDeferredToolsReloadCoordinator {
  shouldSuppressProviderTerminal(scope: AgentChatTarget): boolean;
  hasActiveReload(scope: AgentChatTarget): boolean;
}

export interface SessionWorkOwnerTarget {
  projectId: string;
  worktreeId: string;
  chatId: string;
  executionContext?: string;
}

export type SessionInterruptedChatRecord = UsageLimitedChatEntry & {
  turnStartedAt?: number;
};

export interface SessionHelperInvocation {
  readonly waitForQuotaRecovery?: (
    failure: { readonly resets_at?: string },
    signal?: AbortSignal,
  ) => Promise<void>;
  readonly providerType: 'claude' | 'ollama' | 'codex';
  readonly source: AgentAuditModelSource;
  readonly harness: Exclude<
    ModelHarness,
    'cursor' | 'copilot' | 'opencode' | 'antigravity'
  >;
  readonly resolvedModel?: string;
  readonly sdkModel?: string;
  readonly envOverride?: Record<string, string>;
  readonly codexConfig?: Record<string, unknown>;
  readonly aiCreditsRouted: boolean;
  readonly modelGatewayRouted?: boolean;
  readonly accountProxyRouted?: boolean;
  readonly accountProxyAccountKey?: string;
  readonly dispose: () => void;
}

export interface SessionClaudeWorkerRunResult<T> {
  workerId: string;
  sessionId: string;
  sessionStarted: boolean;
  result: T | string | null;
  finalText: string;
  usage: HelperUsage;
  transcript: unknown[];
  transcriptJsonl: string;
  proposedPlan?: string;
  status: string;
  error?: string;
  invalidOutput?: boolean;
}

export interface SessionCodexThreadHandle {
  readonly threadId: string;
  runTurn(input: {
    input: Array<{ type: 'text'; text: string; text_elements: Array<never> }>;
    effort?: string | null;
    serviceTier?: 'fast' | 'flex' | null;
    onEvent?: (event: unknown) => void;
  }): Promise<{
    readonly status: string;
    readonly finalText: string;
    readonly usage?: HelperUsage;
    readonly error?: string;
    readonly errorInfo?: unknown;
  }>;
  delete(): Promise<void>;
}

export interface SessionCodexSpeedAdmission {
  readonly speed: CodexSpeed;
  reportTurnFailure(
    runtimeModel: string | null | undefined,
    failure: { codexErrorInfo?: unknown; message?: string },
  ): boolean;
}

export interface SessionWorkerProviderRuntime {
  providerFor(
    providerType: AgentProviderType,
    interfacePort: AgentSessionHostInterfacePort,
  ): Promise<AgentProvider>;
}

export interface SessionHostLoggingPort {
  readonly warn: (message: string, context?: unknown) => void;
  readonly error: (message: string, error: unknown) => void;
}

export interface SessionHostProvidersPort {
  workerProviderRuntimeFor(
    harness: ModelHarness,
  ): Promise<SessionWorkerProviderRuntime | undefined>;
  ensureProviderAuthBaselineForSession(
    providerType: 'claude' | 'codex',
    reason: 'session-create',
  ): Promise<boolean | void>;
  peekProviderNativeAuthAvailability(): {
    readonly claude?: boolean;
    readonly codex?: boolean;
  };
}

export interface SessionHostSecretsPort {
  ensureChatSecretStoreLoaded(): Promise<void>;
  createSecretStorageBackstop(
    scope: AgentChatTarget,
    cwd: string,
  ): Promise<SessionSecretStorageBackstop>;
}

export interface SessionHostObservabilityPort {
  readonly getExecutionObservabilityIngest: () => SessionExecutionObservabilityIngest;
  readonly getObservabilityService: () => SessionObservabilityService;
  readonly classifyChatTurnFailure: (input: {
    provider: AgentProviderType;
    error?: string;
  }) => { readonly category: string } | null;
}

export interface SessionHostBillingAndRoutingPort {
  isAiCreditsChosenOverAccountProxy(
    aiCreditsRouting: AiCreditsRoutingState | undefined,
    subscriptionBillingOverride?: boolean,
  ): boolean;
  resolveAiCreditsRoutingActivation(
    storedAiCreditsRouting: AiCreditsRoutingState | undefined,
    provider: AgentProviderType,
  ): { modelId?: string } | null;
  subscribeAiCreditsRoutingModeChanges(listener: () => void): () => void;
  effectiveTabAiCreditsRouting(
    routing: AiCreditsRoutingState | undefined,
    provider: 'claude' | 'codex' | undefined,
    now?: number,
  ): AiCreditsRoutingState | undefined;
  peekSignedOutBillingRoute(
    providerType: 'claude' | 'codex',
  ): 'native' | 'routes' | 'no-billing-source';
  readonly isModelBlockedByStoredPolicy: (
    modelId: string | undefined,
    owner?: WorkOwner,
  ) => Promise<boolean>;
  assertTurnModelGatewayRoute(
    modelId: string | undefined,
    providerType: string | undefined,
    owner: WorkOwner | undefined | (() => Promise<WorkOwner | undefined>),
    stage: 'before-save' | 'session',
    options?: { deferToPolicy?: boolean },
  ): Promise<void>;
  checkModelGatewayRoute(
    modelId: string | undefined,
    owner: WorkOwner | undefined,
  ): Promise<{ ok: true; orgRoute: boolean } | { ok: false; message: string }>;
  accountProxySettingsSignature(harness: 'claude' | 'codex'): string;
  /**
   * Loads the chats' account choices (CAN-10320) before a session is matched
   * or created, so {@link accountProxyChatUsesNativeSignIn} is current.
   */
  prepareAccountProxyChatRoutes(harness: 'claude' | 'codex'): Promise<void>;
  /**
   * Whether the chat chose the device's own Claude sign-in over the account
   * proxy and the proxy routes Claude now. Synchronous, for the routing
   * signature: changing the choice recreates only that chat's session.
   */
  accountProxyChatUsesNativeSignIn(
    harness: 'claude' | 'codex',
    sessionKey: string,
  ): boolean;
  previewAccountProxySessionRoute(
    options: {
      harness: 'claude' | 'codex';
      model?: ChatModel;
      resolveWorkOwner: () => Promise<WorkOwner | undefined>;
      requiredConnectionId?: string;
      /** The chat's session; a chat pinned to a proxy account fails closed. */
      sessionId?: string;
    },
    requireKnownAbsence?: boolean,
    readOptions?: { readonly allowRepair?: boolean },
  ): Promise<boolean>;
  allowsAutomaticCall(id: 'helpers.unconnected-codex'): boolean;
}

export interface SessionHostWorkOwnerPort {
  captureSessionWorkOwner(session: SessionWorkOwnerTarget): void;
  peekSessionWorkOwner(
    session: SessionWorkOwnerTarget,
  ): Promise<WorkOwner | undefined>;
  resolveBackgroundWorkOwner(
    target: { projectId: string; worktreeId: string; chatId?: string },
    executionContext: string | undefined,
  ): Promise<WorkOwner | undefined>;
  resolveEnforcementOwner(owner: WorkOwner | undefined): WorkOwner | undefined;
  resolveSessionWorkOwner(
    session: SessionWorkOwnerTarget,
  ): Promise<WorkOwner | undefined>;
}

export interface SessionHostPluginsPort {
  readonly getInheritedPluginDefaultsRevision: (scope: {
    projectId: string;
    worktreeId: string;
  }) => number;
  subscribePluginDefaultsRevision(listener: () => void): () => void;
  cleanupChatSkillPluginDir(
    projectId: string,
    worktreeId: string,
    chatId: string,
  ): void;
  cleanupWorktreeChatPluginDirs(projectId: string, worktreeId: string): void;
}

export interface SessionHostApprovalsAndToolsPort {
  setAppliedApprovalReader(
    reader: (
      projectId: string,
      worktreeId: string,
      chatId: string,
    ) =>
      | {
          mode: ApprovalMode | undefined;
          rules: readonly ApprovalRule[] | undefined;
        }
      | undefined,
  ): void;
  hasPendingApprovalsForSession(sessionKey: string): boolean;
  hasPendingRequestsForSession(sessionKey: string): boolean;
  readonly rejectAllForSession: (sessionKey: string) => void;
  deferredToolsReloadCoordinator(): SessionDeferredToolsReloadCoordinator;
}

export interface SessionHostBackgroundAndQueuePort {
  readonly flushAndStopOutputPollingForSession: (
    sessionKey: string,
  ) => Promise<void>;
  stopAllOutputPolling(): void;
  emitSessionEndedBackgroundTaskNotification(
    target: AgentChatTarget,
    task: {
      taskId: string;
      toolUseId?: string;
      description?: string;
      stopCause?: SessionStopCause;
    },
    copy?: { reason: string; summary: string },
  ): void;
  flushTelemetryWorktreeNow(
    projectId: string,
    worktreeId: string,
  ): Promise<void>;
  recordInterruptedChats(
    entries: readonly SessionInterruptedChatRecord[],
  ): Promise<void>;
  /**
   * CAN-10059: a quit's chats whose turn was running; the host holds them
   * for its clean-quit record, and the next launch continues only a Bot's
   * (CAN-10390).
   */
  noteInterruptedBotChats?(
    entries: readonly SessionInterruptedChatRecord[],
  ): void;
  clearAuthenticationInterruptedChat(
    target: AgentChatTarget,
    attemptId: string,
  ): Promise<void>;
  releaseAuthenticationPauseForStop(
    target: AgentChatTarget,
  ): string | undefined;
  releaseAuthenticationPause(target: AgentChatTarget, attemptId: string): void;
  pauseForAuthentication(
    target: AgentChatTarget,
    attemptId: string,
  ): Promise<void>;
}

export interface SessionHostPreferencesPort {
  readPreferencesFile(): Promise<{
    readonly promptSuggestionsEnabled?: boolean;
    readonly canopyBackgroundProcessesMode: 'canopy' | 'terminal';
    readonly pipelinesMode: 'canopy' | 'terminal';
  }>;
  readPreferencesFileDetailed(): Promise<
    | { readonly authority: 'unreadable' }
    | {
        readonly authority: 'ok' | 'absent';
        readonly preferences: {
          readonly providerModelConfigDefaults?: Partial<
            Record<AgentProviderType, AgentModelConfig>
          >;
        };
      }
  >;
  getProviderModelConfigDefaultsRevision(): number;
  readonly readLocalMemoryEnabledPreference: () => Promise<boolean>;
}

export interface SessionHelperWorkerRequest<T> {
  kind: WorkerAgentHelperKind;
  model: string;
  scope: {
    workspaceId?: string;
    worktreeId?: string;
    chatId?: string;
    executionId?: string;
    repoId?: string;
  };
  origin: 'client' | 'system';
  workOwner?: WorkOwner | null;
  signal?: AbortSignal;
  launch: () => Promise<T>;
  usageOf: (value: T) => HelperUsage | undefined;
}

/** One attempt's displaced Claude text helper launch (CAN-9909). */
export interface SessionDisplacedClaudeTextLaunch {
  /** The worker's complete managed launch environment, routing included. */
  readonly env: Readonly<Record<string, string>>;
  /** Mod admission in the worker's config folder. */
  readonly claudeModAdmission?: {
    readonly settings?: {
      readonly enabledPlugins?: Record<string, false>;
      readonly env?: { readonly CLAUDE_CODE_PLUGIN_DIRS: '' };
    };
    readonly plugins: readonly {
      readonly type: 'local';
      readonly path: string;
    }[];
  };
  /** Ends the launch. */
  readonly dispose: () => void;
}

export interface SessionHostHelperExecutionPort {
  readonly runHelperThroughWorker: <T>(
    request: SessionHelperWorkerRequest<T>,
  ) => Promise<T>;
  readonly claudeQuery: (input: {
    prompt: string;
    options?: {
      model?: string;
      systemPrompt?: string;
      maxTurns?: number;
      cwd?: string;
      pathToClaudeCodeExecutable?: string;
      env?: Record<string, string | undefined>;
      sandbox?: {
        ripgrep?: {
          command: string;
        };
      };
      allowedTools?: string[];
      tools?: string[];
      disallowedTools?: string[];
      mcpServers?: Record<string, never>;
      extraArgs?: Record<string, string | null>;
      permissionMode?: 'default' | 'plan' | 'dontAsk' | 'bypassPermissions';
      persistSession?: boolean;
      resume?: string;
      settings?: Record<string, unknown>;
      /** Policy-tier settings no user, project or local setting overrides. */
      managedSettings?: Record<string, unknown>;
      plugins?: Array<{ type: 'local'; path: string }>;
      settingSources?: Array<'user' | 'project' | 'local'>;
      effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max';
      thinking?:
        | { type: 'adaptive' }
        | { type: 'enabled'; budgetTokens?: number }
        | { type: 'disabled' };
      maxThinkingTokens?: number;
      useOffMainSpawn?: boolean;
    };
  }) => AsyncIterable<unknown>;
  runClaudeWorker<T>(request: {
    kind: string;
    label: string;
    cwd: string;
    systemPrompt: string;
    prompt: string;
    model?: ChatModel;
    thinkingLevel?: ThinkingLevel;
    permission?: {
      permissionMode?: 'plan' | 'bypassPermissions' | 'acceptEdits';
      allowDangerouslySkipPermissions?: boolean;
      tools?: string[];
      allowedTools?: string[];
      disallowedTools?: string[];
    };
    approvalMode?: ApprovalMode;
    settingSources?: Array<'user' | 'project' | 'local'>;
    maxTurns?: number;
    claudeEnvOverride?: Record<string, string>;
    resumeSessionId?: string;
    projectId?: string;
  }): Promise<SessionClaudeWorkerRunResult<T>>;
  resolveClaudeModAdmissionLaunch(options: {
    cwd: string;
    environment?: { runtime: 'agent'; workspaceId?: string } | false;
    claudeConfigDir?: string;
    settingSources?: Array<'user' | 'project' | 'local'>;
    plugins?: readonly { readonly type: 'local'; readonly path: string }[];
  }): Promise<
    | {
        readonly settings?: {
          readonly enabledPlugins?: Record<string, false>;
          readonly env?: { readonly CLAUDE_CODE_PLUGIN_DIRS: '' };
        };
        readonly plugins: readonly {
          readonly type: 'local';
          readonly path: string;
        }[];
      }
    | undefined
  >;
  /**
   * CAN-9909: a Claude text helper (a chat title, archive or handoff
   * summary) whose saved Claude terminal mode the build displaced runs each
   * SDK attempt on the host's displaced launch gate: the worker's managed
   * terminal environment and routing for the workspace, and its Mod
   * admission. Resolves `undefined` when no terminal worker was displaced;
   * rejects with the gate's typed refusal. The caller disposes each launch.
   */
  admitDisplacedClaudeTextLaunch(request: {
    cwd: string;
    workspaceId?: string;
    /** The host's own routing for the helper (AI credits, proxy, Ollama). */
    trustedEnvOverride?: Record<string, string>;
    /** The Claude session the attempt resumes. */
    sessionId?: string;
  }): Promise<SessionDisplacedClaudeTextLaunch | undefined>;
  getEffectiveClaudeWorkerModePreferences(preferences: {
    readonly canopyBackgroundProcessesMode: 'canopy' | 'terminal';
    readonly pipelinesMode: 'canopy' | 'terminal';
  }): { readonly canopyBackgroundProcessesMode?: 'canopy' | 'terminal' } | null;
  /**
   * CAN-9909 B4 Batch 2: whether a tool-free, settings-free Claude text helper
   * for this workspace/override runs on core-daemon's Claude worker runner.
   * A saved terminal mode the host converted away from the retained Electron
   * worker still runs such helpers as terminal workers when this is true.
   */
  canRunClaudeTextWorkerOnDaemon?(input: {
    readonly projectId?: string;
    readonly claudeEnvOverride?: Record<string, string>;
  }): boolean;
  readonly markObservedHelperTaskAiCreditsRouted: (
    taskKey: string,
    aiCreditsRouted: boolean,
    accountProxyRouted?: boolean,
  ) => void;
  getContextUsageForClaudeSession(
    projectId: string,
    worktreeId: string,
    chatId: string,
  ): Promise<ChatContextUsageBreakdown | null>;
  stopTaskForClaudeSession(
    projectId: string,
    worktreeId: string,
    chatId: string,
    taskId: string,
  ): Promise<StopBackgroundTaskOutcome>;
  resolveCodexRuntimeEnvironmentProfile(request: {
    runtime: 'agent';
    workspaceId?: string;
  }): {
    readonly environment: Record<string, string>;
    readonly logicalWorkspaceEnvironmentId: string;
    readonly secretVersionFingerprint?: string;
  };
  readonly resolveHelperInvocation: (
    model: string | undefined,
    aiCreditsRouting: AiCreditsRoutingState | undefined,
    options?: {
      signal?: AbortSignal;
      preserveModelSelection?: boolean;
      personalGatewaySwap?: boolean;
      subscriptionBillingOverride?: boolean;
      allowAiCreditsFallback?: boolean;
      workOwner?: WorkOwner | null;
      workspaceId?: string;
    },
  ) => Promise<SessionHelperInvocation>;
  readonly resolveHelperWorkOwner: (options: {
    workOwner?: WorkOwner | null;
    workspaceId?: string;
  }) => Promise<WorkOwner | undefined>;
  codexRuntimeForWorkerRun(entry: 'runCodexHelperText'): {
    startThread(input: {
      params: Record<string, unknown>;
      capabilitySnapshotId: string;
      capabilityLeaseKind: 'ephemeral';
      capabilityLeaseExpiresAt: string;
      profile: {
        readonly environment: Record<string, string>;
        readonly configArgs: string[];
        readonly logicalWorkspaceEnvironmentId: string;
        readonly secretVersionFingerprint?: string;
        readonly mockProviderId?: string;
      };
    }): Promise<SessionCodexThreadHandle>;
  };
  admitCodexSpeed(
    speed: CodexSpeed,
    evidence: {
      modelSelection?: 'explicit' | 'auto';
      selectedModel?: string | null;
      runtimeModel?: string | null;
      modelSource?: AgentAuditModelSource;
      harness: ModelHarness;
      providerType?: AgentProviderType;
      gateway?: 'ai-credits' | null;
      codexConfig?: Record<string, unknown> | null;
      environment?: Record<string, string>;
      mockProvider?: boolean;
    },
  ): Promise<SessionCodexSpeedAdmission>;
  prepareCodexReportOnlyThread(
    cwd: string,
    config: Record<string, SessionJsonValue | undefined>,
    profile: {
      readonly environment: Record<string, string>;
      readonly configArgs: string[];
      readonly logicalWorkspaceEnvironmentId: string;
      readonly secretVersionFingerprint?: string;
      readonly mockProviderId?: string;
    },
  ): Promise<Record<string, unknown>>;
}

/**
 * Full host port injected into the session core by the composing process
 * (`desktop-runtime.ts` on Electron main, or the daemon agent host).
 */
export interface AgentSessionHostPort
  extends
    SessionHostProvidersPort,
    SessionHostSecretsPort,
    SessionHostObservabilityPort,
    SessionHostBillingAndRoutingPort,
    SessionHostWorkOwnerPort,
    SessionHostPluginsPort,
    SessionHostApprovalsAndToolsPort,
    SessionHostPreferencesPort {
  /** Lane 2's turn-frame sink (`@canopy/core-runtime/node/chat/host/turn-frames`). */
  readonly turnFrames: ChatTurnFrameSink;
  readonly logging: SessionHostLoggingPort;
  readonly backgroundAndQueue: SessionHostBackgroundAndQueuePort;
  readonly helperExecution: SessionHostHelperExecutionPort;
}

export class AgentSessionHostPortNotConfiguredError extends Error {
  constructor() {
    super('No agent host has configured its AgentSessionHostPort.');
    this.name = 'AgentSessionHostPortNotConfiguredError';
  }
}

export class AgentSessionHostPortAlreadyConfiguredError extends Error {
  constructor() {
    super('Another agent host already configured its AgentSessionHostPort.');
    this.name = 'AgentSessionHostPortAlreadyConfiguredError';
  }
}

declare global {
  var __canopyAgentSessionHostPortTestResolver:
    | (() => AgentSessionHostPort)
    | undefined;
}

export type SingleHostSlotTuple<T> = readonly [
  configure: (value: T) => void,
  has: () => boolean,
  get: () => T,
  onConfigured: (
    onValue: (value: T) => void,
    onReset?: () => void,
  ) => () => void,
  setTestResolver: (resolver: (() => T) | undefined) => void,
  resetForTests: () => void,
];

export function createSingleHostSlot<T>(
  notConfiguredError: () => Error,
  alreadyConfiguredError: () => Error,
  readGlobalTestResolver: () => (() => T) | undefined,
  writeGlobalTestResolver: (resolver: (() => T) | undefined) => void,
): SingleHostSlotTuple<T> {
  let configured: T | undefined;
  let configuredByTest = false;
  let testResolver: (() => T) | undefined;
  let testResolverDisabled = false;
  const configureListeners = new Set<(value: T) => void>();
  const resetListeners = new Set<() => void>();

  const notifyConfigured = (value: T): void => {
    for (const listener of [...configureListeners]) {
      listener(value);
    }
  };

  return [
    (value: T): void => {
      if (configured && configured !== value && !configuredByTest) {
        throw alreadyConfiguredError();
      }
      const changed = configured !== value;
      configured = value;
      configuredByTest = false;
      if (changed) notifyConfigured(value);
    },
    (): boolean => configured !== undefined,
    (): T => {
      if (configured) return configured;
      const resolver = testResolverDisabled
        ? undefined
        : (testResolver ?? readGlobalTestResolver());
      if (resolver) {
        const resolved = resolver();
        configured = resolved;
        configuredByTest = true;
        notifyConfigured(resolved);
        return resolved;
      }
      throw notConfiguredError();
    },
    (onValue: (value: T) => void, onReset?: () => void): (() => void) => {
      configureListeners.add(onValue);
      if (onReset) resetListeners.add(onReset);
      if (configured) onValue(configured);
      return (): void => {
        configureListeners.delete(onValue);
        if (onReset) resetListeners.delete(onReset);
      };
    },
    (resolver: (() => T) | undefined): void => {
      testResolver = resolver;
      testResolverDisabled = false;
      writeGlobalTestResolver(resolver);
    },
    (): void => {
      configured = undefined;
      configuredByTest = false;
      testResolver = undefined;
      testResolverDisabled = true;
      for (const listener of [...resetListeners]) {
        listener();
      }
    },
  ];
}

export const [
  configureAgentSessionHostPort,
  hasAgentSessionHostPort,
  agentSessionHostPort,
  onAgentSessionHostPortConfigured,
  setAgentSessionHostPortTestResolver,
  resetAgentSessionHostPortForTests,
] = createSingleHostSlot<AgentSessionHostPort>(
  () => new AgentSessionHostPortNotConfiguredError(),
  () => new AgentSessionHostPortAlreadyConfiguredError(),
  () => globalThis.__canopyAgentSessionHostPortTestResolver,
  (resolver) => {
    globalThis.__canopyAgentSessionHostPortTestResolver = resolver;
  },
);

export type {
  AgentModelConfig,
  AgentProviderType,
  AiCreditsRoutingState,
  ApprovalMode,
  ApprovalRule,
  ChatModel,
  ChatSendMessageRequest,
  ChatTabPluginSelections,
  ChatTurnFrame,
  ChatTurnFrameIngestResult,
  ChatTurnFrameSink,
  CodexSpeed,
  ModelHarness,
  ThinkingLevel,
  WorkOwner,
};
