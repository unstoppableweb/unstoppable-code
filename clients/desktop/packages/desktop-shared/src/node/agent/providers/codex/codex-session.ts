import { createOwnedTurnState } from '../../session/owned-turn-state';
import type { AgentInterfacePort } from './host-bridge';
import { parseLeadingInvocationToken } from '@canopy/execution-engine/lib/invocation-prefix-normalizer';
import { isWatchDelegatesCompatibilityName } from '@canopy/desktop-shared/node/delegation/watch-delegates-tombstone';
import {
  appliedCodexTurnSettings,
  artifactRepublishRuntimeFields,
  unattendedPluginOptions,
} from '@canopy/core-runtime/node/agent/session';
import { observeRoutedCodexTurnStart } from '../../session/session-event-router';
import { detectCodexQuotaReached } from '@canopy/desktop-shared/remote-control/provider-usage-limit';
import {
  codexProviderHostPort,
  type CodexSkillUsageTrackerContract,
} from '@canopy/core-runtime/node/agent/providers/codex';
import { withProxyFailureRestored } from '@canopy/desktop-shared/node/agent/ai-credits-proxy-failure-restore';
import { CANOPY_INJECTED_TOOL_REGISTRY } from '@canopy/execution-engine/lib/canopy-injected-tools';
import {
  codexSpeedFastMode,
  codexSpeedFromFastMode,
  type CodexSpeed,
} from '@canopy/execution-engine/lib/codex-speed';
import {
  admitCodexSpeed,
  codexPersistentTurnGuard,
  CodexPersistentUnavailableError,
  type CodexPersistentAdmission,
  buildCodexSpeedRouteFacts,
  codexSpeedGatewayForOrigin,
  reportCodexSpeedTurnFailure,
} from './speed-policy';
import { resolveCodexContextWindowConfig } from './context-window';
import type { CodexContextWindowSetting } from '@canopy/execution-engine/lib/codex-context-window';
import { type CodexSpeedRouteFacts } from '@canopy/execution-engine/lib/codex-speed-availability';
import {
  APP_ADVISOR_TOOL_REGISTRY,
  getAppAdvisorLedgerToolNames,
} from '@canopy/desktop-shared/lib/app-advisor-tools';
import { randomUUID } from 'node:crypto';
import { BRAND } from '@canopy/brand/current';
import {
  AI_CREDITS_NO_BILLING_SOURCE_EVENT_FLAG,
  AI_CREDITS_SIGN_IN_RESOLVES_EVENT_FLAG,
  refusedBillingOwner,
} from '@canopy/protocol';
import { isAiCreditsFailureEventShape } from '@canopy/agent-transcript';
import { ASK_USER_TIMEOUT_MS } from '@canopy/execution-engine/lib/canopy-injected-tool-surfaces';
import type {
  AgentProvider,
  AgentSession,
  AgentSessionOptions,
  AgentSessionSendOptions,
} from '@canopy/core-runtime/node/agent/session';
import {
  scopeDerivedNotices,
  withFailureSourceScope,
} from '@canopy/desktop-shared/node/agent/failure-source-scope';
import {
  isGatewayOnlyModel,
  isOrgGatewayRoute,
  isUnavailableModelSelection,
  resolveCodexReasoningRouteFamily,
  resolveGatewayToolSchemaProfile,
  resolveModelIdForGatewayId,
} from '@canopy/execution-engine/lib/gateway-model-availability';
import { getCodexGatewayProxyService } from './codex-gateway-proxy-service';
import { ensureGatewayCompatibleCodexCatalog } from './gateway-model-catalog';
import { recordEventReceiptTime } from '@canopy/desktop-shared/node/agent/event-receipt-time';
import { classifyAgentFailure } from '@canopy/execution-engine/agent-failures';
import {
  CANOPY_MODEL_ACCESS_FAILURE_FIELD,
  type CodexAccountModelAccessFailure,
} from '@canopy/protocol/auth-recovery';
import { buildProviderAuthFailureEvent } from '@canopy/desktop-shared/node/agent/provider-auth-failure-event';
import { createCodexContractGuard } from '../../session/provider-contract-guard';
import {
  hasAnySelections,
  DEFAULT_CODEX_APP_SERVER_IDLE_TIMEOUT_MINUTES,
  buildAiCreditsRequiredError,
  buildNoBillingSourceError,
  buildSignedOutNoBillingSourceError,
  DEFAULT_CODEX_MODEL,
  DEFAULT_CREDITS_CODEX_MODEL,
  resolveModelAlias,
  NO_BILLING_SOURCE_ERROR_CODE,
  resolveProviderModelConfig,
  INGESTION_LAG_EVENT_TYPE,
  type ChatIngestionLag,
  type ChatIngestionLagEventData,
  type ApprovalMode,
  type CanopyAuthFailureEventData,
  type ResolvedAgentModelConfig,
  type ChatTabPluginSelections,
  type ChatModel,
  type ThinkingLevel,
  type PlanExitRequestEvent,
} from '@canopy/desktop-shared/types';
import {
  buildSessionKey,
  markSessionForNextTurnRecreation,
  isSessionAccountProxyRouted,
  isSessionAiCreditsRouted,
  type CodexBackgroundOwnerToken,
  type CodexLiveBackgroundTaskInput,
} from '@canopy/core-runtime/node/agent/session';
import {
  registerSession,
  unregisterSession,
  createSessionPhaseTimer,
  registerCodexBackgroundOwner,
  replaceCodexLiveBackgroundTasks,
  retireCodexLiveBackgroundTasks,
  recordSessionAccountProxyRoute,
  recordSessionNativeLogin,
} from '@canopy/desktop-shared/node/agent/session/session-manager';
import { notifySteeringEligibilityChanged } from '@canopy/core-runtime/node/agent/session';
import {
  beginCodexSessionTurn,
  finishCodexSessionTurn,
  recordCodexTurnEnd,
  type CodexTurnTerminalEvidence,
} from '@canopy/desktop-shared/node/agent/provider-turn-evidence';
import {
  CodexTurnLifecycleTracker,
  type CodexTurnTrackerObservation,
} from './codex-turn-lifecycle';
import {
  getTurnLifecycleProducer,
  hasTurnLifecycleEnded,
  releaseTurnLifecycleProducer,
} from '@canopy/core-runtime/node/agent/session';
import { type OwnedTurnState } from '@canopy/core-runtime/node/agent/session';
import { CodexAppServerClient } from './app-server-client';
import { codexThreadSandboxKind } from './approval-policy';
import { getDesktopCodexCapabilityStore } from './capability-store';
import { acquireCodexWorkerRuntime as getCodexRuntimeService } from './codex-worker-runtime';
import {
  loadCodexForkContinuation,
  loadPersistedCodexFallbackSeedItems,
} from './transcript-seed';
import { waitForPendingCodexFork } from './fork-thread';
import { handleCanopyDynamicToolCall } from './canopy-dynamic-tools';
import { buildCodexSessionDynamicToolSpecs } from './session-dynamic-tools';
import {
  readPromptSuggestionsEnabled,
  sendPromptSuggestion,
} from '@canopy/core-runtime/node/agent/session';
import { resolveCodexMockAppServerOverride } from '@canopy/execution-engine/node/e2e-mock-env';
import { codexNativeMemoryThreadConfig } from '@canopy/execution-engine/node/lib/native-memory';
import { hasInterfaceTool } from '@canopy/desktop-shared/node/agent/interface-tool-binding';
import {
  codexTurnFailureState,
  turnEndStateStamp,
} from '@canopy/desktop-shared/node/agent/turn-end-state';
import type { JsonValue } from '@canopy/execution-engine/node/codex-runtime/generated/serde_json/JsonValue';
import type { ThreadStartParams } from '@canopy/execution-engine/node/codex-runtime/generated/v2/ThreadStartParams';
import type { CodexIngestionLagChange } from '@canopy/execution-engine/node/codex-runtime/runtime-service';
import type {
  CodexBackgroundSnapshot,
  CodexNativeBackgroundWork,
} from '@canopy/execution-engine/node/codex-runtime';
import { CODEX_PROJECT_DOC_THREAD_CONFIG } from '@canopy/execution-engine/node/codex-runtime/thread-config';
import { classifyCodexTransportError } from '@canopy/execution-engine/node/codex-runtime/transport-errors';
import type { CodexConfig } from '@canopy/execution-engine/lib/codex-model-config';
import {
  agentSecretUseTools,
  ambientSecretModeChanged,
  authorizeInstalledItemUninstall,
  bindInMemoryAttachments,
  buildAccountProxyUsageLimitedEntry,
  buildCodexProxyConfigObject,
  buildLedgerPlanModeInstruction,
  buildOrgGatewayCodexBaseUrl,
  buildProxyBaseUrl,
  buildUsageLimitedEntry,
  captureSessionWorkOwner,
  chatVisualsEligible,
  checkModelGatewayRoute,
  classifyAccountChangeResumeReason,
  classifyProviderRunEvent,
  clearSessionProxyFailure,
  clearSessionStreamOutcome,
  codexAggregateSkillInvocationNamesForRefs,
  commitCodexRepairThreadId,
  commitPendingPlanExit,
  consumeLocalStreamInterruption,
  consumeSessionProxyFailure,
  copyProviderRunProvenance,
  createShowVisualHost,
  createSkillUsageTracker,
  detectAiCreditsNoBillingSource,
  emitAiCreditsNoBillingSource,
  emitAiCreditsRoutingStatus,
  emitAiCreditsUsageLimitReached,
  getAiCreditsRoutingContext,
  getAttentionTracker,
  getBuiltinAppPluginName,
  getExecutionObservabilityIngest,
  getFileCommentsInSession,
  getMcpHttpProxyService,
  getMockLlmOrigin,
  getProviderRunDescriptor,
  handleAppAdvisorDynamicToolCall,
  handlePipelineEditorDynamicToolCall,
  hasUserSuppliedProviderCredential,
  isAiCreditsChosenOverAccountProxy,
  isCodeGraphAvailableForWorkspace,
  isCodexStreamDisconnectFailure,
  isCodexSubagentTerminalEvent,
  isCoworkWorkspace,
  isProviderNativelyAuthenticated,
  isProviderNativelyAuthenticatedBeforeRefusal,
  isProviderNativelyAuthenticatedForRouting,
  isRootTerminalChatEventData,
  loadCachedInventory,
  loadGitPreferences,
  loadWorktreePipelineYaml,
  loadWorktreeScriptOutput,
  logMainProcessError,
  logMainProcessWarn,
  managedDelegationEnabled,
  markOrgGatewayCredentialRejected,
  markProviderQuotaReached,
  matchInvocationEntry,
  mayExposeLedgerTools,
  normalizeInvocationToken,
  noteChatSessionEvent,
  openCodexAmbientSecretEnv,
  openLedgerChatTools,
  orgGatewayInferenceAdapterOption,
  peekProviderAccountIdentity,
  readChatExcerpt,
  readCodexRootThreadId,
  readLocalMemoryEnabledPreference,
  recordChatEventDropped,
  recordUsageLimitedChat,
  refreshProviderAuthAfterNativeFailure,
  requestShowFilesThroughLease,
  resolveAccountProxySessionRoute,
  resolveAiCreditsRoutingDecision,
  resolveCodexAccountModelAccessFailure,
  resolveCodexRuntimeEnvironmentProfile,
  resolveEffectiveChatPluginContext,
  resolveEffectivePluginSelectionRefs,
  resolveGatewayModelEntry,
  resolveOrgGatewayCredential,
  resolvePlugins,
  resolveSessionAiCreditsAttribution,
  resolveSessionWorkOwner,
  resolveWorkspaceRecordingSnapshot,
  respondToFileCommentInSession,
  routingAttemptOf,
  saveLocalMemory,
  searchChats,
  searchLocalMemory,
  startQuotaObservation,
  watchAccountProxySwitches,
  type ApprovalSessionHandle,
  type CanopyInjectedToolRuntime,
  type CodexAmbientSecretEnv,
  type CodexRuntimeEnvironmentProfile,
  type InvocationTokenInventoryEntry,
  type LedgerChatTarget,
  type LedgerChatToolsSession,
  type ManagedDelegationSession,
  type ResolvedPlugins,
} from './host-bridge';

function isUnknownDynamicToolError(message: string | undefined): boolean {
  if (!message) return false;
  return /unknown\s+dynamic\s+tool|dynamic\s+tool\s+(?:unknown|not\s+found)/i.test(
    message,
  );
}

function toCodexLiveBackgroundTaskInput(
  work: CodexNativeBackgroundWork,
): CodexLiveBackgroundTaskInput {
  if (work.kind === 'child') {
    return {
      taskId: work.id,
      taskType: 'local_agent',
      description: 'Background agent',
      ...(work.toolUseId ? { toolUseId: work.toolUseId } : {}),
    };
  }
  return {
    taskId: work.id,
    taskType: 'local_bash',
    description: 'Background terminal',
    toolUseId: work.itemId,
  };
}

async function resolveCodexStandaloneInvocationEntries(
  selections: ChatTabPluginSelections,
): Promise<InvocationTokenInventoryEntry[]> {
  try {
    const warnings: string[] = [];
    const effectiveRefs = await resolveEffectivePluginSelectionRefs(
      selections,
      warnings,
    );
    const generatedNames = codexAggregateSkillInvocationNamesForRefs(
      effectiveRefs.skillRefs,
      warnings,
    );
    return Array.from(generatedNames.values(), (generatedName) => ({
      invocationKey: `$${getBuiltinAppPluginName()}:${generatedName}`,
      kind: 'skill',
      name: generatedName,
    }));
  } catch {
    return [];
  }
}

const INCOMPATIBLE_REASONING_HISTORY_ITEM_FIELD =
  /input(?:\[\d+\]|\.\d+)\.(?:encrypted_content|content|type|internal_chat_message_metadata_passthrough)\b/i;

function isStaleProxyRouteError(message: string | undefined): boolean {
  return (
    message !== undefined && /proxy route is no longer available/i.test(message)
  );
}

const MAX_STALE_PROXY_ROUTE_RECOVERIES = 3;

const FOREIGN_ENCRYPTED_HISTORY =
  /\binvalid_encrypted_content\b|\bencrypted content\b[^\n]{0,200}?\bcould not be (?:verified|decrypted)\b/i;

function isIncompatibleReasoningHistoryError(
  message: string | undefined,
): boolean {
  if (!message) return false;
  if (FOREIGN_ENCRYPTED_HISTORY.test(message)) return true;
  if (!INCOMPATIBLE_REASONING_HISTORY_ITEM_FIELD.test(message)) return false;
  return /(?:array_above_max_length|unknown|unrecognized|unsupported|extra_forbidden|invalid_type|invalid_value|not\s+(?:permitted|allowed|supported))/i.test(
    message,
  );
}

function isOverlengthCallIdError(message: string | undefined): boolean {
  return (
    message !== undefined &&
    /\binput(?:\[\d+\]|\.\d+)\.call_id\b/i.test(message) &&
    /\bmax(?:imum)?(?: length)?(?: (?:is|of))?[: ]+64\b/i.test(message) &&
    /\b(?:string_above_max_length|too long|length \d+)\b/i.test(message)
  );
}

const MAX_INCOMPATIBLE_REASONING_HISTORY_REBUILDS = 3;

const CODEX_PLUGIN_RESOLUTION_RETRY_DELAYS_MS = [150, 750, 2_000, 5_000];
const SESSION_DESTROYED_ERROR_MESSAGE = 'session_destroyed';

const appliedCodexContextWindows = new WeakMap<
  CodexAppServerClient,
  {
    setting: CodexContextWindowSetting | undefined;
    effectiveSetting: CodexContextWindowSetting;
    model: ChatModel | undefined;
    pending?: CodexSpeedRouteFacts;
  }
>();

interface QueuedCodexMessage {
  thinkingLevel: ThinkingLevel;
  persistentSelection?: { model: string | undefined; generation: number };
  text: string;
  submissionId: string;
  userMessageId?: string;
  revivesSettledTurn?: boolean;
  staleProxyRouteRetried?: boolean;
  staleProxyRouteRecoverySignal?: AbortSignal;
  countsTowardSkillUsage?: boolean;
  skillUsageTurnId?: string;
}

interface CodexIngestionLagOwner {
  client: CodexAppServerClient | null;
  hasPositiveSample: boolean;
  retired: boolean;
}

interface CodexBackgroundSessionOwner {
  client: CodexAppServerClient;
  token: CodexBackgroundOwnerToken | undefined;
  epoch: string;
  revision: number;
  unsubscribe: (() => void) | undefined;
  detached: boolean;
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const finish = (): void => {
      clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal.addEventListener('abort', finish, { once: true });
  });
}

function formatUnknownError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isSessionDestroyedError(error: unknown): boolean {
  return (
    error instanceof Error && error.message === SESSION_DESTROYED_ERROR_MESSAGE
  );
}

function withTurnMetadata(
  data: unknown,
  turn: QueuedCodexMessage | undefined,
): unknown {
  if (!isRecord(data)) {
    return data;
  }
  const descriptor = getProviderRunDescriptor(data);
  const runClassification = classifyProviderRunEvent(data);
  const trustedRun =
    runClassification.kind === 'ordinary' ? runClassification.run : undefined;
  const trustedLate = runClassification.kind === 'transcript_only';
  const explicitMessageId =
    typeof data.canopy_turn_user_message_id === 'string'
      ? data.canopy_turn_user_message_id
      : undefined;
  const messageId =
    descriptor?.executionUserMessageId ??
    explicitMessageId ??
    turn?.userMessageId;
  const stamped = { ...data };
  if (trustedLate || trustedRun?.origin === 'provider_owned') {
    delete stamped.canopy_turn_revival;
  }
  if (messageId) stamped.canopy_turn_user_message_id = messageId;

  const event = isRecord(data.event) ? data.event : undefined;
  const isProviderOwnedStart =
    trustedRun?.origin === 'provider_owned' &&
    event?.type === 'turn.started' &&
    event.thread_id === trustedRun.threadId &&
    event.turn_id === trustedRun.turnId;
  if (isProviderOwnedStart) {
    stamped.canopy_turn_revival = true;
  } else if (
    !trustedLate &&
    trustedRun?.origin !== 'provider_owned' &&
    turn?.revivesSettledTurn
  ) {
    stamped.canopy_turn_revival = true;
  }
  return copyProviderRunProvenance(data, stamped);
}

function isAiCreditsFailureEvent(data: unknown): boolean {
  if (!isRecord(data)) return false;
  if (data.type === 'codex') {
    return isAiCreditsFailureEventShape(data.event, 'codex');
  }
  return isAiCreditsFailureEventShape(data, 'claude');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readCodexTurnTerminalOutcome(
  data: unknown,
): CodexTurnTerminalEvidence['outcome'] | undefined {
  if (!isRecord(data)) return undefined;

  if (data.type === 'codex' && isRecord(data.event)) {
    if (data.event.type === 'turn.completed') {
      return data.event.status === 'interrupted' ? 'interrupted' : 'completed';
    }
    if (data.event.type === 'turn.failed') {
      return 'failed';
    }
    return undefined;
  }

  if (data.type === 'error') return 'failed';
  if (data.type !== 'result') return undefined;

  const resultText =
    typeof data.result === 'string' ? data.result.trim().toLowerCase() : '';
  const terminalReason =
    typeof data.terminal_reason === 'string'
      ? data.terminal_reason.toLowerCase()
      : '';
  if (
    resultText === 'turn cancelled' ||
    resultText === 'session aborted' ||
    resultText === 'session ended' ||
    terminalReason === 'aborted_streaming' ||
    terminalReason === 'aborted_tools'
  ) {
    return 'interrupted';
  }
  return data.is_error === true ? 'failed' : 'completed';
}

function codexTurnOutcomeForError(
  error: unknown,
): CodexTurnTerminalEvidence['outcome'] {
  if (
    error instanceof Error &&
    (error.message === 'turn_cancelled' ||
      error.message === SESSION_DESTROYED_ERROR_MESSAGE ||
      error.message === AI_CREDITS_BACKSTOP_ABORT_ERROR)
  ) {
    return 'interrupted';
  }
  return 'failed';
}

async function hasCodexCapabilityRecord(threadId: string): Promise<boolean> {
  try {
    return (
      (await getDesktopCodexCapabilityStore().readLease(threadId)) !== null
    );
  } catch {
    return false;
  }
}

function appendPluginMcpDiscoveryInstructions(
  developerInstructions: string | undefined,
  mcpServersConfig: ResolvedPlugins['codexMcpServers'] | undefined,
): string | undefined {
  const serverIds = Object.keys(mcpServersConfig ?? {}).sort();
  if (serverIds.length === 0) {
    return developerInstructions;
  }

  const discoveryInstructions = [
    'Selected plugin MCP servers configured for this chat:',
    ...serverIds.map((serverId) => `- ${serverId}`),
    '',
    'MCP resource and resource-template listings are not complete server inventories: tool-only plugin MCP servers do not appear in them. When asked which MCP servers or plugin capabilities are available, or when a selected plugin could help, use Codex tool search to inspect ALL_TOOLS for matching MCP tools before concluding that a server is unavailable.',
  ].join('\n');

  const baseInstructions = developerInstructions?.trim();
  return baseInstructions
    ? `${baseInstructions}\n\n${discoveryInstructions}`
    : discoveryInstructions;
}

function recordPluginResolutionRetry(
  turnState: OwnedTurnState,
  reason: 'resolution_error',
  attempt: number,
  retryDelayMs: number,
  details: unknown,
): void {
  turnState.recordSessionEvent({
    type: 'phase',
    phase: 'codex.resolve_plugins.retry',
    reason,
    attempt,
    retryDelayMs,
    details,
  });
}

const AI_CREDITS_BACKSTOP_ABORT = 'backstop-abort';

const AI_CREDITS_BACKSTOP_ABORT_ERROR = 'ai_credits_backstop_abort';

export interface CodexCompatibleInvocation {
  runtimeModel?: string;
  envOverride?: Record<string, string>;
  codexConfig?: CodexConfig;
}

interface CodexProviderOptions {
  providerType?: 'codex' | 'ollama';
  emitIngestionLag?: (
    target: { projectId: string; worktreeId: string; chatId: string },
    data: ChatIngestionLagEventData,
  ) => void | Promise<void>;
  prepareInvocation?: (
    model: ChatModel | undefined,
    reason: 'session-start' | 'model-change',
  ) => Promise<CodexCompatibleInvocation>;
}

function mergeCodexConfig(
  base: CodexConfig | undefined,
  overlay: CodexConfig | undefined,
): CodexConfig | undefined {
  if (!base) return overlay;
  if (!overlay) return base;
  const baseProviders =
    typeof base.model_providers === 'object' &&
    base.model_providers !== null &&
    !Array.isArray(base.model_providers)
      ? base.model_providers
      : {};
  const overlayProviders =
    typeof overlay.model_providers === 'object' &&
    overlay.model_providers !== null &&
    !Array.isArray(overlay.model_providers)
      ? overlay.model_providers
      : {};
  return {
    ...base,
    ...overlay,
    ...(base.model_providers || overlay.model_providers
      ? {
          model_providers: {
            ...baseProviders,
            ...overlayProviders,
          },
        }
      : {}),
  };
}

async function resolveCodexAiCreditsRouting(
  opts: AgentSessionOptions,
  emit: (data: unknown) => void | Promise<void>,
): Promise<
  | {
      config: NonNullable<ThreadStartParams['config']>;
      selectedModel: string;
      gatewayModel: string;
      supportedThinkingLevels: readonly ThinkingLevel[];
      modelCatalogPath?: string;
    }
  | typeof AI_CREDITS_BACKSTOP_ABORT
  | null
> {
  if (opts.providerType === 'ollama') return null;
  let nativeAuthPromise: Promise<boolean> | undefined;
  const checkNativeAuth = (): Promise<boolean> =>
    (nativeAuthPromise ??= isProviderNativelyAuthenticatedForRouting(
      'codex',
      'ai-credits-routing',
    ));
  const decision = await resolveAiCreditsRoutingDecision(
    opts.aiCreditsRouting,
    'codex',
    checkNativeAuth,
    opts.subscriptionBillingOverride,
  );
  const attempt = routingAttemptOf(decision);
  const signedOutWithoutBillingSource = decision.kind === 'no-billing-source';
  const gatewayCheck = await checkModelGatewayRoute(
    opts.model,
    await resolveSessionWorkOwner(opts),
  );
  if (!gatewayCheck.ok) throw new Error(gatewayCheck.message);
  const gatewayEnforced = gatewayCheck.orgRoute;
  if (
    (attempt?.reason === 'no-native-auth' || signedOutWithoutBillingSource) &&
    !gatewayEnforced &&
    hasUserSuppliedProviderCredential('codex', opts.projectId)
  ) {
    return null;
  }
  const selectedModel =
    attempt?.modelId ??
    opts.model ??
    (attempt ? DEFAULT_CREDITS_CODEX_MODEL : undefined);
  if (isUnavailableModelSelection(selectedModel, 'codex')) {
    await emit({
      type: 'error',
      error:
        'This model is no longer available. Pick another model to continue.',
    });
    return AI_CREDITS_BACKSTOP_ABORT;
  }
  const entry =
    resolveGatewayModelEntry(selectedModel) ??
    (attempt &&
    !gatewayEnforced &&
    selectedModel !== undefined &&
    resolveModelAlias(selectedModel) === DEFAULT_CODEX_MODEL &&
    !(await checkNativeAuth())
      ? resolveGatewayModelEntry(DEFAULT_CREDITS_CODEX_MODEL)
      : undefined);
  if (gatewayEnforced && entry?.origin !== 'org-gateway') {
    await emit({
      type: 'error',
      error:
        'Your organization requires model traffic to use its configured gateway.',
    });
    return AI_CREDITS_BACKSTOP_ABORT;
  }
  const gatewayOnly = entry?.gatewayOnly === true;
  const enforcedOrgRoute = gatewayEnforced && entry?.origin === 'org-gateway';
  if (signedOutWithoutBillingSource && !gatewayOnly && !enforcedOrgRoute) {
    await emit({
      type: 'error',
      error_code: NO_BILLING_SOURCE_ERROR_CODE,
      error: buildSignedOutNoBillingSourceError('Codex'),
    });
    return AI_CREDITS_BACKSTOP_ABORT;
  }
  if (!attempt && !gatewayOnly && !enforcedOrgRoute) {
    return null;
  }
  if (!entry) {
    const nativelyAuthenticated =
      attempt?.reason === 'no-native-auth'
        ? false
        : await isProviderNativelyAuthenticated('codex', 'ai-credits-routing');
    if (!nativelyAuthenticated) {
      await emit({
        type: 'error',
        error:
          "This model can't be used with AI Credits and Codex isn't connected. Connect Codex or pick a model covered by AI Credits.",
      });
      return AI_CREDITS_BACKSTOP_ABORT;
    }
    return null;
  }
  if (entry.origin === 'org-gateway') {
    try {
      const attribution = await resolveSessionAiCreditsAttribution(opts);
      const credential = await resolveOrgGatewayCredential(
        entry,
        attribution.workOwner,
      );
      const modelCatalogPath = await ensureGatewayCompatibleCodexCatalog();
      const mockLlmOrigin = getMockLlmOrigin();
      const requestBaseUrl = mockLlmOrigin ?? credential.baseUrl;
      const route = await getCodexGatewayProxyService().registerRoute({
        sessionId: buildSessionKey(
          opts.projectId,
          opts.worktreeId,
          opts.chatId,
        ),
        upstreamUrl: buildOrgGatewayCodexBaseUrl(requestBaseUrl),
        allowedPaths: ['/responses'],
        resolveToken: async () => {
          const refreshed = await resolveOrgGatewayCredential(
            entry,
            attribution.workOwner,
          );
          return {
            token: refreshed.apiKey,
            credentialVersion: refreshed.credentialVersion,
          };
        },
        stripCacheControl: entry.promptCachePassthrough === false,
        ...orgGatewayInferenceAdapterOption(entry),
        onCredentialRejected: (status, credentialVersion) =>
          markOrgGatewayCredentialRejected(
            entry.organizationId ?? '',
            status,
            credentialVersion,
          ),
      });
      return {
        config: buildCodexProxyConfigObject(entry, route.baseUrl, attribution),
        selectedModel: selectedModel ?? entry.modelId,
        gatewayModel: entry.gatewayId,
        supportedThinkingLevels: [...entry.supportedThinkingLevels],
        ...(modelCatalogPath ? { modelCatalogPath } : {}),
      };
    } catch (error) {
      await emit({
        type: 'error',
        error: error instanceof Error ? error.message : String(error),
      });
      return AI_CREDITS_BACKSTOP_ABORT;
    }
  }
  const attribution = await resolveSessionAiCreditsAttribution(opts);
  const context = await getAiCreditsRoutingContext({
    owner: attribution.workOwner,
  });
  if (!context || !context.creditsEligible) {
    if (gatewayOnly) {
      await emitAiCreditsNoBillingSource(emit, 'codex');
      await emit({
        type: 'error',
        ...(context?.creditsEligibilityKnown === true
          ? {
              [AI_CREDITS_NO_BILLING_SOURCE_EVENT_FLAG]: true,
              ...refusedBillingOwner(attribution.workOwner),
            }
          : {}),
        error_code: NO_BILLING_SOURCE_ERROR_CODE,
        error: buildAiCreditsRequiredError(BRAND.displayName),
      });
      return AI_CREDITS_BACKSTOP_ABORT;
    }
    const refuse =
      attempt?.reason === 'no-native-auth' ||
      (context !== null &&
        context.creditsEligibilityKnown &&
        !hasUserSuppliedProviderCredential('codex', opts.projectId) &&
        !(await isProviderNativelyAuthenticatedBeforeRefusal(
          'codex',
          'ai-credits-routing',
        )));
    if (refuse) {
      const balanceEmpty = context !== null && context.creditsEligibilityKnown;
      if (balanceEmpty) await emitAiCreditsNoBillingSource(emit, 'codex');
      await emit({
        type: 'error',
        ...(balanceEmpty
          ? {
              [AI_CREDITS_NO_BILLING_SOURCE_EVENT_FLAG]: true,
              [AI_CREDITS_SIGN_IN_RESOLVES_EVENT_FLAG]: true,
              ...refusedBillingOwner(attribution.workOwner),
            }
          : {}),
        error_code: NO_BILLING_SOURCE_ERROR_CODE,
        error: buildNoBillingSourceError('Codex'),
      });
      return AI_CREDITS_BACKSTOP_ABORT;
    }
    return null;
  }
  const modelCatalogPath = await ensureGatewayCompatibleCodexCatalog();
  const route = await getCodexGatewayProxyService().registerRoute({
    sessionId: buildSessionKey(opts.projectId, opts.worktreeId, opts.chatId),
    upstreamUrl: buildProxyBaseUrl(context.cloudBaseUrl, 'codex'),
    allowedPaths: ['/responses'],
    resolveToken: async () => {
      const refreshed = await getAiCreditsRoutingContext({
        owner: attribution.workOwner,
        forceRefresh: true,
      });
      return refreshed?.accountIdentity === context.accountIdentity
        ? refreshed.cskToken
        : null;
    },
  });
  return {
    config: buildCodexProxyConfigObject(entry, route.baseUrl, attribution),
    selectedModel: selectedModel ?? entry.modelId,
    gatewayModel: entry.gatewayId,
    supportedThinkingLevels: [...entry.supportedThinkingLevels],
    ...(modelCatalogPath ? { modelCatalogPath } : {}),
  };
}

export class CodexProvider implements AgentProvider<
  AgentSessionOptions,
  AgentInterfacePort
> {
  private readonly providerType: 'codex' | 'ollama';
  private readonly emitIngestionLag?: CodexProviderOptions['emitIngestionLag'];
  private readonly prepareInvocation?: CodexProviderOptions['prepareInvocation'];

  constructor(options?: CodexProviderOptions) {
    this.providerType = options?.providerType ?? 'codex';
    this.emitIngestionLag = options?.emitIngestionLag;
    this.prepareInvocation = options?.prepareInvocation;
  }

  createSession(
    opts: AgentSessionOptions,
    onEvent: (data: unknown) => void | Promise<void>,
    interfacePort: AgentInterfacePort,
  ): AgentSession {
    const key = buildSessionKey(opts.projectId, opts.worktreeId, opts.chatId);
    const lifecycleScope = {
      projectId: opts.projectId,
      worktreeId: opts.worktreeId,
      chatId: opts.chatId,
    };
    const turnLifecycleTracker = new CodexTurnLifecycleTracker(
      getTurnLifecycleProducer('codex', lifecycleScope),
      (turnId) => hasTurnLifecycleEnded(lifecycleScope, turnId),
    );
    const onTurnLifecycleObservation = (
      observation: CodexTurnTrackerObservation,
    ): void => {
      const publishedBinding =
        turnLifecycleTracker.observeWithPublishedBinding(observation);
      if (
        publishedBinding &&
        (observation.type === 'turn-started' ||
          observation.type === 'input-bound')
      ) {
        observeRoutedCodexTurnStart(
          lifecycleScope,
          session,
          observation.threadId,
          observation.turnId,
          publishedBinding.userMessageIds,
        );
      }
    };
    const turnState = createOwnedTurnState(key, () => session);
    const pluginRouteOwnerId = `codex-session:${key}:${randomUUID()}`;
    let stopAccountProxySwitches: (() => void) | undefined;
    captureSessionWorkOwner(opts);
    const codeGraphToolsAdvertised =
      opts.codeGraphToolsAdvertised ??
      ((opts.assistantMode ?? 'default') === 'default' &&
        !isCoworkWorkspace(opts.projectId) &&
        isCodeGraphAvailableForWorkspace(opts.projectId));
    const sessionOpts: AgentSessionOptions = {
      ...opts,
      providerType: this.providerType,
      executionHarness: 'codex',
      codeGraphToolsAdvertised,
      sessionApprovalRules: opts.sessionApprovalRules ?? [],
    };
    const sessionAbort = new AbortController();

    let accountProxyConnectionId: string | undefined;
    const messageQueue: QueuedCodexMessage[] = [];
    const skillUsage = createSkillUsageTracker(opts);
    let waitingForMessage:
      | ((msg: QueuedCodexMessage | undefined) => void)
      | null = null;
    let currentModelConfig: ResolvedAgentModelConfig =
      resolveProviderModelConfig(
        'codex',
        {
          thinkingLevel: opts.thinkingLevel,
          modelConfig: opts.modelConfig,
          codexFastModeEnabled: opts.codexFastModeEnabled,
        },
        undefined,
      );
    function setRequestedCodexSpeed(speed: CodexSpeed): void {
      currentModelConfig = {
        ...currentModelConfig,
        speed,
        fastMode: codexSpeedFastMode(speed),
      };
    }
    let currentThinkingLevel: ThinkingLevel = currentModelConfig.thinkingLevel;
    let currentModel: ChatModel | undefined = opts.model;
    let currentSelectedModel: ChatModel | undefined =
      opts.selectedModel ?? opts.model;
    const preparedInvocationState: {
      runtimeModel?: string;
      extraEnv: Record<string, string> | null;
      threadConfig?: NonNullable<ThreadStartParams['config']>;
    } = {
      extraEnv: null,
      threadConfig: { ...CODEX_PROJECT_DOC_THREAD_CONFIG },
    };
    const prepareInvocation = this.prepareInvocation;
    let currentPlanMode = opts.planMode ?? false;
    let currentProposalMode: 'optional' | 'required' =
      opts.codexProposalMode ?? 'optional';
    let currentIdleTimeoutMinutes =
      opts.codexAppServerIdleTimeoutMinutes ??
      DEFAULT_CODEX_APP_SERVER_IDLE_TIMEOUT_MINUTES;
    let idleTimer: ReturnType<typeof setTimeout> | null = null;
    let turnInProgress = false;
    let turnCancelling = false;
    let turnPreparationController = new AbortController();
    let forceClientReleaseAfterTurn = false;
    let forceClientReleaseAfterDelegation = false;
    let forceClientReleaseAfterBackgroundWork = false;
    let releaseClientAfterDelegation = false;
    let destroyed = false;
    let client: CodexAppServerClient | null = null;
    let codexAmbient: CodexAmbientSecretEnv | null = null;
    const ingestionLagTarget = {
      projectId: opts.projectId,
      worktreeId: opts.worktreeId,
      chatId: opts.chatId,
    };
    const ingestionLagOwners = new WeakMap<
      CodexAppServerClient,
      CodexIngestionLagOwner
    >();
    const codexBackgroundOwners = new WeakMap<
      CodexAppServerClient,
      CodexBackgroundSessionOwner
    >();
    const codexBackgroundSnapshots = new WeakMap<
      CodexAppServerClient,
      CodexBackgroundSnapshot
    >();
    let activeIngestionLagOwner: CodexIngestionLagOwner | null = null;
    const emitIngestionLag = this.emitIngestionLag;
    const samplePromptSuggestion = (
      terminal: Record<string, unknown>,
      turnUserMessageId: string,
    ): void => {
      const event = isRecord(terminal.event) ? terminal.event : undefined;
      const sampler = client;
      if (
        this.providerType !== 'codex' ||
        !sampler ||
        typeof event?.thread_id !== 'string' ||
        typeof event.turn_id !== 'string'
      )
        return;
      const threadId = event.thread_id;
      const turnId = event.turn_id;
      void readPromptSuggestionsEnabled()
        .then((enabled) =>
          enabled ? sampler.samplePromptSuggestion({ threadId, turnId }) : null,
        )
        .then((suggestion): Promise<void> | undefined => {
          if (suggestion === null || client !== sampler) return undefined;
          return sendPromptSuggestion(
            interfacePort,
            ingestionLagTarget,
            suggestion,
            turnUserMessageId,
          );
        })
        .catch((): void => undefined);
    };
    const emitIngestionLagObservation = (
      lag: ChatIngestionLag | null,
    ): void => {
      if (!emitIngestionLag) return;
      const data: ChatIngestionLagEventData = {
        type: INGESTION_LAG_EVENT_TYPE,
        lag,
      };
      try {
        const delivery = emitIngestionLag(ingestionLagTarget, data);
        if (delivery) void delivery.catch(() => undefined);
      } catch {}
    };
    const retireIngestionLagOwner = (
      retiredClient: CodexAppServerClient | null,
    ): void => {
      if (!retiredClient) return;
      const owner = ingestionLagOwners.get(retiredClient);
      if (!owner || owner.retired) return;
      owner.retired = true;
      if (activeIngestionLagOwner === owner) {
        activeIngestionLagOwner = null;
      }
      if (owner.hasPositiveSample) {
        owner.hasPositiveSample = false;
        emitIngestionLagObservation(null);
      }
    };
    const emitIngestionLagSample = (
      owner: CodexIngestionLagOwner,
      sample: ChatIngestionLag,
    ): void => {
      if (
        destroyed ||
        owner.retired ||
        owner.client === null ||
        client !== owner.client ||
        activeIngestionLagOwner !== owner
      ) {
        return;
      }
      if (sample.catchingUp) {
        owner.hasPositiveSample = true;
        emitIngestionLagObservation(sample);
      } else if (owner.hasPositiveSample) {
        owner.hasPositiveSample = false;
        emitIngestionLagObservation(null);
      }
    };
    let activeTurn: QueuedCodexMessage | undefined;
    let activeTurnStartedAt = 0;
    let lastExecutionUserMessageId: string | undefined;
    let activeProviderOwnedEvidence:
      | {
          generation: NonNullable<
            ReturnType<typeof getProviderRunDescriptor>
          >['generation'];
          threadId: string;
          turnId: string;
          executionUserMessageId: string;
        }
      | undefined;
    let managedDelegation: ManagedDelegationSession | undefined;
    let managedInitialization: Promise<void> | undefined;
    let currentApprovalMode: ApprovalMode = opts.approvalMode ?? 'ask';
    const rawApprovalSession = interfacePort.broker.createApprovalSession({
      sessionKey: key,
      getTurnUserMessageId: () => activeTurn?.userMessageId,
      projectId: opts.projectId,
      worktreeId: opts.worktreeId,
      chatId: opts.chatId,
      chatTurn: opts.assistantMode !== 'pipeline-editor',
      provider: 'codex',
      workspaceRoot: opts.cwd,
      mode: currentApprovalMode,
      sessionRules: sessionOpts.sessionApprovalRules ?? [],
      onAwaitingUser: () => turnState.markTurnAwaitingUser(),
    });
    const approvalSession: ApprovalSessionHandle = {
      check: (approvalCheck, display) =>
        turnCancelling
          ? Promise.resolve({
              decision: 'deny',
              message: 'The owning turn was cancelled.',
            })
          : rawApprovalSession.check(approvalCheck, display),
      setMode: (mode) => rawApprovalSession.setMode(mode),
      reevaluatePendingApprovals: (mode, previousMode) =>
        rawApprovalSession.reevaluatePendingApprovals(mode, previousMode),
      invalidatePending: () => rawApprovalSession.invalidatePending?.(),
      botModeToolRefusal: (tool, input, toolUseId) =>
        rawApprovalSession.botModeToolRefusal?.(tool, input, toolUseId) ?? null,
      dispose: () => rawApprovalSession.dispose(),
    };
    const beginTurnCancellation = (): void => {
      turnCancelling = true;
      turnPreparationController.abort(new Error('turn_cancelled'));
      approvalSession.invalidatePending?.();
    };
    let rootThreadId =
      opts.assistantMode === 'pipeline-editor' ? undefined : opts.sdkSessionId;
    const sourceProviderType = this.providerType;

    const clearIdleTimer = (): void => {
      if (idleTimer !== null) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
    };

    const hasLiveCodexBackgroundWork = (
      candidateClient: CodexAppServerClient,
    ): boolean => {
      const snapshot = codexBackgroundSnapshots.get(candidateClient);
      return (
        candidateClient.hasLiveBackgroundWork() ||
        (snapshot !== undefined &&
          (snapshot.work.length > 0 || snapshot.reconciling))
      );
    };

    const retireCodexBackgroundManagerToken = (
      owner: CodexBackgroundSessionOwner,
    ): void => {
      const token = owner.token;
      owner.token = undefined;
      if (token) retireCodexLiveBackgroundTasks(token);
    };

    const detachCodexBackgroundOwner = (
      retiredClient: CodexAppServerClient | null,
    ): void => {
      if (!retiredClient) return;
      const owner = codexBackgroundOwners.get(retiredClient);
      if (!owner) return;

      owner.detached = true;
      owner.unsubscribe?.();
      owner.unsubscribe = undefined;
      codexBackgroundOwners.delete(retiredClient);
      retireCodexBackgroundManagerToken(owner);
    };

    const retireClientSessionOwners = (
      retiredClient: CodexAppServerClient | null,
    ): void => {
      retireIngestionLagOwner(retiredClient);
      detachCodexBackgroundOwner(retiredClient);
    };

    const publishCodexBackgroundSnapshot = (
      owner: CodexBackgroundSessionOwner,
      snapshot: CodexBackgroundSnapshot,
      registerIfNeeded: boolean,
    ): void => {
      if (!owner.token && registerIfNeeded && snapshot.work.length > 0) {
        owner.token = registerCodexBackgroundOwner(lifecycleScope);
      }
      if (owner.token) {
        replaceCodexLiveBackgroundTasks(owner.token, {
          revision: snapshot.revision,
          tasks: snapshot.work
            .filter((work) => work.kind !== 'terminal' || !work.foreground)
            .map(toCodexLiveBackgroundTaskInput),
        });
      }
    };

    const releaseIdleClient = (): void => {
      const idleClient = client;
      if (
        destroyed ||
        turnInProgress ||
        !idleClient ||
        idleClient.hasActiveTurn() ||
        hasLiveCodexBackgroundWork(idleClient)
      ) {
        return;
      }
      if (managedDelegation?.activeCount) {
        releaseClientAfterDelegation = true;
        return;
      }
      releaseClientAfterDelegation = false;

      disposeClient(idleClient);
    };

    const disposeClient = (disposedClient: CodexAppServerClient): void => {
      if (client !== disposedClient) return;
      clearIdleTimer();
      forceClientReleaseAfterTurn = false;
      forceClientReleaseAfterDelegation = false;
      forceClientReleaseAfterBackgroundWork = false;
      releaseClientAfterDelegation = false;
      rootThreadId = disposedClient.getThreadId() ?? rootThreadId;
      retireClientSessionOwners(disposedClient);
      disposedClient.dispose();
      codexAmbient?.dispose();
      codexAmbient = null;
      if (client === disposedClient) {
        client = null;
        notifySteeringEligibilityChanged(key);
      }
    };

    const releaseClientForReload = (): void => {
      const live = client;
      if (!live) return;
      if (turnInProgress) {
        forceClientReleaseAfterTurn = true;
      } else if (managedDelegation?.activeCount) {
        forceClientReleaseAfterDelegation = true;
      } else if (hasLiveCodexBackgroundWork(live)) {
        forceClientReleaseAfterBackgroundWork = true;
      } else {
        disposeClient(live);
      }
    };

    const scheduleIdleClientRelease = (): void => {
      clearIdleTimer();
      if (
        destroyed ||
        turnInProgress ||
        !client ||
        client.hasActiveTurn() ||
        hasLiveCodexBackgroundWork(client)
      ) {
        return;
      }

      idleTimer = setTimeout(() => {
        idleTimer = null;
        if (
          destroyed ||
          turnInProgress ||
          !client ||
          client.hasActiveTurn() ||
          hasLiveCodexBackgroundWork(client)
        ) {
          return;
        }
        releaseIdleClient();
      }, currentIdleTimeoutMinutes * 60_000);
      idleTimer.unref?.();
    };

    const handleCodexBackgroundSnapshot = (
      owner: CodexBackgroundSessionOwner,
      snapshot: CodexBackgroundSnapshot,
    ): void => {
      if (owner.detached || destroyed || owner.client !== client) {
        return;
      }

      if (snapshot.epoch !== owner.epoch) {
        owner.epoch = snapshot.epoch;
        owner.revision = snapshot.revision;
        codexBackgroundSnapshots.set(owner.client, snapshot);
        retireCodexBackgroundManagerToken(owner);
        publishCodexBackgroundSnapshot(owner, snapshot, true);
      } else {
        if (snapshot.revision <= owner.revision) return;
        owner.revision = snapshot.revision;
        codexBackgroundSnapshots.set(owner.client, snapshot);
        publishCodexBackgroundSnapshot(owner, snapshot, true);
      }

      if (hasLiveCodexBackgroundWork(owner.client)) {
        clearIdleTimer();
      } else if (!turnInProgress) {
        scheduleIdleClientRelease();
      }
    };

    const registerCodexBackgroundClient = (
      nextClient: CodexAppServerClient,
    ): void => {
      if (codexBackgroundOwners.has(nextClient)) return;

      const initialSnapshot = nextClient.getBackgroundSnapshot();
      const token = registerCodexBackgroundOwner(lifecycleScope);
      const owner: CodexBackgroundSessionOwner = {
        client: nextClient,
        token,
        epoch: initialSnapshot.epoch,
        revision: initialSnapshot.revision,
        unsubscribe: undefined,
        detached: false,
      };
      codexBackgroundOwners.set(nextClient, owner);
      codexBackgroundSnapshots.set(nextClient, initialSnapshot);
      publishCodexBackgroundSnapshot(owner, initialSnapshot, false);

      const unsubscribe = nextClient.subscribeBackgroundWork((snapshot) => {
        handleCodexBackgroundSnapshot(owner, snapshot);
      });
      owner.unsubscribe = unsubscribe;
      if (owner.detached) unsubscribe();
    };

    const markCodexTurnStarting = (): void => {
      clearIdleTimer();
      turnPreparationController = new AbortController();
      turnCancelling = false;
      turnInProgress = true;
    };

    const markCodexTurnFinished = (): void => {
      turnInProgress = false;
      turnCancelling = false;
      if (forceClientReleaseAfterTurn) {
        forceClientReleaseAfterTurn = false;
        releaseClientForReload();
      } else if (
        (forceClientReleaseAfterDelegation &&
          !managedDelegation?.activeCount) ||
        forceClientReleaseAfterBackgroundWork
      ) {
        forceClientReleaseAfterDelegation = false;
        releaseClientForReload();
      } else if (releaseClientAfterDelegation) {
        releaseIdleClient();
      } else if (!destroyed) {
        scheduleIdleClientRelease();
      }
    };

    const clearCodexTurnInProgress = (): void => {
      turnInProgress = false;
      turnCancelling = false;
    };

    const disposeSession = (): void => {
      if (destroyed) return;
      destroyed = true;
      stopAccountProxySwitches?.();
      stopAccountProxySwitches = undefined;
      clearIdleTimer();
      retireClientSessionOwners(client);
      client?.dispose();
      codexAmbient?.dispose();
      codexAmbient = null;
      notifySteeringEligibilityChanged(key);
      approvalSession.dispose();
      skillUsage.dispose();
      getMcpHttpProxyService().unregisterRoutesForSession(pluginRouteOwnerId);
      if (turnState.ownsKeyResources()) {
        getMcpHttpProxyService().unregisterRoutesForSession(key);
        getCodexGatewayProxyService().unregisterRoutesForSession(key);
        clearSessionProxyFailure(key);
      }
      void getCodexRuntimeService().revokeStdioMcpRoutes(pluginRouteOwnerId);
      turnLifecycleTracker.closeOpenTurns();
      releaseTurnLifecycleProducer('codex', lifecycleScope);
      unregisterSession(key, session);
      if (waitingForMessage) {
        waitingForMessage(undefined);
        waitingForMessage = null;
      }
    };

    sessionAbort.signal.addEventListener('abort', () => {
      disposeSession();
    });

    const shutdownController = new AbortController();
    let destroyRequested = false;
    let runPromise: Promise<void> = Promise.resolve();
    let destroyPromise: Promise<void> | undefined;
    const readAppliedContextWindow = ():
      | CodexContextWindowSetting
      | undefined => {
      const live = client;
      return live?.getSteeringTarget()
        ? appliedCodexContextWindows.get(live)?.effectiveSetting
        : undefined;
    };
    const session: AgentSession = {
      sendMessage(text: string, sendOptions?: AgentSessionSendOptions): void {
        bindInMemoryAttachments(
          isRecord(opts.pipelineEditorRuntime)
            ? opts.pipelineEditorRuntime.workflowAttachments
            : undefined,
          sendOptions?.userMessageId,
          sendOptions?.inMemoryAttachments,
        );
        clearIdleTimer();
        const thinkingLevel =
          sendOptions?.codexThinkingLevel ?? currentThinkingLevel;
        messageQueue.push({
          thinkingLevel,
          ...(thinkingLevel === 'persistent'
            ? {
                persistentSelection: {
                  model: currentModel,
                  generation:
                    codexProviderHostPort().modelGatewayAndRouting.getCodexSpeedCatalogSnapshot()
                      .generation,
                },
              }
            : {}),
          text,
          submissionId: randomUUID(),
          countsTowardSkillUsage: sendOptions?.countsTowardSkillUsage === true,
          skillUsageTurnId: randomUUID(),
          ...(sendOptions?.userMessageId
            ? { userMessageId: sendOptions.userMessageId }
            : {}),
        });
        turnState.noteSessionMessageQueued(messageQueue.length);
        if (waitingForMessage) {
          const resolver = waitingForMessage;
          waitingForMessage = null;
          resolver(messageQueue.shift());
          turnState.noteSessionMessageQueued(messageQueue.length);
        }
      },
      getProviderSessionId(): string | undefined {
        return client?.getThreadId() ?? rootThreadId;
      },
      continuesConversation(approvalMode): boolean {
        return (
          client?.hasReadyThread() === true &&
          !client.needsSandboxReopen(approvalMode)
        );
      },
      usesMcpServerConfig(
        serverId: string,
        configId: string,
      ): { displayName: string } | undefined {
        return getMcpHttpProxyService().getSessionMcpRoute(
          pluginRouteOwnerId,
          serverId,
          configId,
        );
      },
      async reloadMcpServers(): Promise<void> {
        await client?.reloadMcpServers();
      },
      async steerActiveTurn(
        text: string,
        clientUserMessageId?: string,
      ): Promise<boolean> {
        return (
          (await client?.steerActiveTurn(text, clientUserMessageId)) ?? false
        );
      },
      getSteeringCapabilities: () =>
        client?.getSteeringCapabilities() ?? {
          provider: 'codex',
          generation: '',
          steer: false,
          withdraw: false,
          interrupt: false,
        },
      getAppliedCodexContextWindow: () => readAppliedContextWindow(),
      getAppliedCodexThinkingLevel: (turnId) =>
        client?.getAppliedThinkingLevel(turnId),
      getAppliedCodexAiCreditsRouted: (turnId) =>
        client?.getAppliedAiCreditsRouted(turnId),
      getAppliedCodexServiceTier: (turnId) =>
        client?.getAppliedServiceTier(turnId),
      getTypedSteerAppliedSettings: (turnId) =>
        appliedCodexTurnSettings({
          thinkingLevel: client?.getAppliedThinkingLevel(turnId),
          aiCreditsRouted: client?.getAppliedAiCreditsRouted(turnId),
          serviceTier: client?.getAppliedServiceTier(turnId),
          contextWindow: readAppliedContextWindow(),
        }),
      getSteeringTarget: () => client?.getSteeringTarget(),
      getSteeringWorkingDirectory: () => opts.cwd,
      submitSteeringInput: (text, attemptId, userMessageId, target, handoff) =>
        client?.submitSteeringInput(
          text,
          attemptId,
          target,
          userMessageId,
          handoff,
        ) ??
        Promise.resolve({
          kind: 'rejected',
          attemptId,
          reason: 'The provider session is not ready',
        }),
      isDisposed(): boolean {
        return destroyed || destroyRequested;
      },
      async cancel(): Promise<void> {
        beginTurnCancellation();
        if (!activeTurn && messageQueue.length > 0) {
          messageQueue.splice(0);
          turnState.noteSessionMessageQueued(0);
        }
        managedDelegation?.retireTurn();
        await client?.interruptTurn({
          approvalSessionAlreadyInvalidated: true,
        });
      },
      destroy(): Promise<void> {
        if (destroyPromise) return destroyPromise;
        destroyRequested = true;
        shutdownController.abort();
        beginTurnCancellation();
        if (waitingForMessage) {
          waitingForMessage(undefined);
          waitingForMessage = null;
        }
        destroyPromise = (async (): Promise<void> => {
          try {
            await client?.interruptTurn({
              approvalSessionAlreadyInvalidated: true,
            });
            const drainTimeout = setTimeout(() => {
              const drainClient = client;
              retireClientSessionOwners(drainClient);
              drainClient?.dispose();
            }, 5_000);
            drainTimeout.unref?.();
            try {
              await runPromise;
            } finally {
              clearTimeout(drainTimeout);
            }
          } finally {
            sessionAbort.abort();
            disposeSession();
          }
        })();
        return destroyPromise;
      },
      setPlanMode(enabled: boolean): Promise<void> {
        currentPlanMode = enabled;
        return Promise.resolve();
      },
      setManagedDelegationMode(mode): void {
        if (mode !== undefined) managedDelegation?.updatePolicy(mode);
      },
      async setApprovalMode(mode: ApprovalMode): Promise<void> {
        const previousMode = currentApprovalMode;
        currentApprovalMode = mode;
        approvalSession.setMode(mode);
        void ambientSecretModeChanged({
          projectId: opts.projectId,
          worktreeId: opts.worktreeId,
          chatId: opts.chatId,
        });
        await client?.setApprovalMode(mode);
        if (
          codexThreadSandboxKind(previousMode) !== codexThreadSandboxKind(mode)
        )
          releaseClientForReload();
      },
      setSpeed(speed: CodexSpeed): Promise<void> {
        setRequestedCodexSpeed(speed);
        return Promise.resolve();
      },
      setFastMode(enabled: boolean): Promise<void> {
        setRequestedCodexSpeed(codexSpeedFromFastMode(enabled));
        return Promise.resolve();
      },
      setCodexFastMode(enabled: boolean): Promise<void> {
        setRequestedCodexSpeed(codexSpeedFromFastMode(enabled));
        return Promise.resolve();
      },
      async setContextWindow(setting): Promise<void> {
        const next: ResolvedAgentModelConfig = { ...currentModelConfig };
        delete next.contextWindow;
        if (setting !== undefined) next.contextWindow = setting;
        currentModelConfig = next;
        const live = client;
        if (!live) return;
        const applied = appliedCodexContextWindows.get(live);
        const usesModelDefault =
          setting === undefined || setting === 'model-default';
        let unchanged = applied
          ? (applied.setting ?? 'model-default') ===
              (setting ?? 'model-default') &&
            (usesModelDefault || applied.model === currentModel)
          : usesModelDefault;
        if (unchanged && applied?.pending) {
          unchanged = !(
            await resolveCodexContextWindowConfig(setting, applied.pending)
          ).resolved;
        }
        if (unchanged || client !== live) return;
        releaseClientForReload();
      },
      setCodexProposalMode(mode: 'optional' | 'required'): Promise<void> {
        currentProposalMode = mode;
        return Promise.resolve();
      },
      setCodexAppServerIdleTimeoutMinutes(minutes: number): Promise<void> {
        currentIdleTimeoutMinutes = minutes;
        if (!turnInProgress) {
          scheduleIdleClientRelease();
        }
        return Promise.resolve();
      },
      setThinkingLevel(level: ThinkingLevel): Promise<void> {
        currentThinkingLevel = level;
        currentModelConfig = { ...currentModelConfig, thinkingLevel: level };
        return Promise.resolve();
      },
      async setModel(model: ChatModel): Promise<void> {
        currentModel = model;
        currentSelectedModel = model;
        if (!prepareInvocation) return;
        const prepared = await prepareInvocation(model, 'model-change');
        preparedInvocationState.runtimeModel = prepared.runtimeModel;
        if (preparedInvocationState.extraEnv !== null) {
          preparedInvocationState.extraEnv = {
            ...preparedInvocationState.extraEnv,
            ...(prepared.envOverride ?? {}),
          };
          preparedInvocationState.threadConfig = mergeCodexConfig(
            preparedInvocationState.threadConfig,
            prepared.codexConfig,
          );
          releaseClientForReload();
        }
      },
    };

    registerSession(
      key,
      session,
      sessionAbort,
      sourceProviderType,
      opts.model,
      opts.assistantMode ?? 'default',
      opts.toolProfileHash,
      codeGraphToolsAdvertised,
      opts.executionHarness,
    );

    const withExecutionTurnId = (data: unknown): unknown => {
      if (
        !isRecord(data) ||
        data.canopy_execution_turn_id !== undefined ||
        !isRootTerminalChatEventData(data, rootThreadId)
      )
        return data;
      const event =
        data.type === 'codex' && isRecord(data.event) ? data.event : undefined;
      const executionTurnId = event
        ? typeof event.thread_id === 'string' &&
          typeof event.turn_id === 'string'
          ? turnLifecycleTracker.executionTurnId(event.thread_id, event.turn_id)
          : undefined
        : typeof data.canopy_turn_user_message_id === 'string'
          ? turnLifecycleTracker.latestExecutionTurnIdFor(
              data.canopy_turn_user_message_id,
            )
          : undefined;
      return executionTurnId === undefined
        ? data
        : { ...data, canopy_execution_turn_id: executionTurnId };
    };

    const emitEvent = (data: unknown): void | Promise<void> => {
      const receivedAtMonotonicMs = performance.now();
      const providerRunClassification = classifyProviderRunEvent(data, {
        projectId: opts.projectId,
        worktreeId: opts.worktreeId,
        chatId: opts.chatId,
      });
      if (providerRunClassification.kind === 'reject') {
        const event = isRecord(data) && isRecord(data.event) ? data.event : {};
        const eventType =
          typeof event.type === 'string' ? event.type : 'unknown';
        recordChatEventDropped({
          projectId: opts.projectId,
          worktreeId: opts.worktreeId,
          chatId: opts.chatId,
          providerType: 'codex',
          gate: eventType.startsWith('item.')
            ? 'codex_root_output_stale'
            : 'codex_root_completion_stale',
          reason: providerRunClassification.reason,
          data: {
            eventType,
            ...(typeof event.thread_id === 'string'
              ? { threadId: event.thread_id }
              : {}),
            ...(typeof event.turn_id === 'string'
              ? { turnId: event.turn_id }
              : {}),
          },
        });
        return;
      }
      if (providerRunClassification.kind === 'transcript_only') {
        const eventData = withTurnMetadata(data, undefined);
        if (isRecord(eventData)) {
          recordEventReceiptTime(eventData, receivedAtMonotonicMs);
        }
        return onEvent(eventData);
      }
      const runDescriptor = getProviderRunDescriptor(data);
      const trustedRun =
        providerRunClassification.kind === 'ordinary'
          ? providerRunClassification.run
          : undefined;
      const rawEvent = isRecord(data) && isRecord(data.event) ? data.event : {};
      if (
        trustedRun?.origin === 'provider_owned' &&
        rawEvent.type === 'turn.started' &&
        rawEvent.thread_id === trustedRun.threadId &&
        rawEvent.turn_id === trustedRun.turnId
      ) {
        activeProviderOwnedEvidence = {
          generation: trustedRun.generation,
          threadId: trustedRun.threadId,
          turnId: trustedRun.turnId,
          executionUserMessageId: trustedRun.executionUserMessageId,
        };
        beginCodexSessionTurn(key, trustedRun.executionUserMessageId);
      }
      if (trustedRun) {
        lastExecutionUserMessageId = trustedRun.executionUserMessageId;
      }
      managedDelegation?.observe(
        data,
        trustedRun?.executionUserMessageId ?? activeTurn?.userMessageId,
        client?.getThreadId(),
      );
      rootThreadId = readCodexRootThreadId(data) ?? rootThreadId;
      let providerAuthEvent: CanopyAuthFailureEventData | null = null;
      const accountScope = isSessionAiCreditsRouted(
        opts.projectId,
        opts.worktreeId,
        opts.chatId,
      )
        ? 'ai_credits'
        : 'native';
      const proxyFailure =
        accountScope === 'ai_credits' && isAiCreditsFailureEvent(data)
          ? (consumeSessionProxyFailure(key) ??
            (isCodexStreamDisconnectFailure(data)
              ? consumeLocalStreamInterruption(key, activeTurnStartedAt)
              : undefined))
          : undefined;
      const restoredData = proxyFailure
        ? withProxyFailureRestored(data, proxyFailure)
        : data;
      const stampedData =
        proxyFailure && isRecord(restoredData)
          ? copyProviderRunProvenance(data, restoredData)
          : restoredData;
      const eventData = withExecutionTurnId(
        withTurnMetadata(stampedData, activeTurn),
      );
      const rawTerminalOutcome = readCodexTurnTerminalOutcome(eventData);
      if (rawTerminalOutcome === 'interrupted') clearSessionStreamOutcome(key);
      const providerOwnedTerminal =
        trustedRun?.origin === 'provider_owned' &&
        rawTerminalOutcome !== undefined &&
        activeProviderOwnedEvidence?.generation === trustedRun.generation &&
        activeProviderOwnedEvidence.threadId === trustedRun.threadId &&
        activeProviderOwnedEvidence.turnId === trustedRun.turnId;
      if (providerOwnedTerminal && trustedRun) {
        recordCodexTurnEnd(key, {
          turnUserMessageId: trustedRun.executionUserMessageId,
          outcome: rawTerminalOutcome,
          endedAtMs: Date.now(),
        });
      }
      if (
        isRecord(eventData) &&
        eventData.type === 'codex' &&
        activeTurn &&
        rawTerminalOutcome !== undefined &&
        !isCodexSubagentTerminalEvent(eventData, rootThreadId)
      ) {
        recordCodexTurnEnd(key, {
          ...(activeTurn.userMessageId !== undefined
            ? { turnUserMessageId: activeTurn.userMessageId }
            : {}),
          outcome: rawTerminalOutcome,
          endedAtMs: Date.now(),
        });
        if (
          rawTerminalOutcome === 'completed' &&
          activeTurn.userMessageId !== undefined &&
          trustedRun?.origin !== 'provider_owned'
        ) {
          samplePromptSuggestion(eventData, activeTurn.userMessageId);
        }
      }
      const resumeReason = isSessionAccountProxyRouted(
        opts.projectId,
        opts.worktreeId,
        opts.chatId,
      )
        ? null
        : classifyAccountChangeResumeReason('codex', data, accountScope);
      const sideAdmissions: Promise<void>[] = [];
      const emitDerivedNotice = scopeDerivedNotices(onEvent, eventData);
      const proxyInterruption =
        isRecord(data) &&
        data.type === 'result' &&
        data.is_error === true &&
        isSessionAccountProxyRouted(
          opts.projectId,
          opts.worktreeId,
          opts.chatId,
        )
          ? buildAccountProxyUsageLimitedEntry(
              {
                projectId: opts.projectId,
                worktreeId: opts.worktreeId,
                chatId: opts.chatId,
                provider: 'codex',
                detectedAt: Date.now(),
                accountProxyConnectionId,
                interruptedUserMessageId: activeTurn?.userMessageId,
              },
              data,
            )
          : null;
      if (
        proxyInterruption &&
        !isCodexSubagentTerminalEvent(data, rootThreadId)
      ) {
        sideAdmissions.push(recordUsageLimitedChat(proxyInterruption));
      }

      if (
        accountScope === 'ai_credits' &&
        detectAiCreditsNoBillingSource(eventData)
      ) {
        const admission = emitAiCreditsNoBillingSource(
          emitDerivedNotice,
          'codex',
        );
        if (admission && typeof admission.then === 'function') {
          sideAdmissions.push(admission);
        }
      }
      const quota = detectCodexQuotaReached(data);
      if (
        resumeReason === 'usage_limit' &&
        quota.reached &&
        !isOrgGatewayRoute(currentSelectedModel)
      ) {
        markProviderQuotaReached(
          'codex',
          quota.resetsAt,
          startQuotaObservation(),
        );
        const admission = emitAiCreditsUsageLimitReached(
          emitDerivedNotice,
          'codex',
          quota.resetsAt,
        );
        if (admission && typeof admission.then === 'function') {
          sideAdmissions.push(admission);
        }
        sideAdmissions.push(
          (async (): Promise<void> => {
            const interruptedUserMessageId = activeTurn?.userMessageId;
            const detectedAt = Date.now();
            const usageResumeAccountEmail =
              peekProviderAccountIdentity('codex')?.accountEmail;
            const workspace = await resolveWorkspaceRecordingSnapshot(
              opts.projectId,
            );
            await recordUsageLimitedChat(
              buildUsageLimitedEntry({
                interruptedUserMessageId,
                projectId: opts.projectId,
                worktreeId: opts.worktreeId,
                chatId: opts.chatId,
                provider: 'codex',
                detectedAt,
                usageResumeAccountEmail,
                resumeReason,
                ...(typeof quota.resetsAt === 'number'
                  ? { resetsAt: quota.resetsAt }
                  : {}),
                workspaceName: workspace.name,
                ...(workspace.type ? { workspaceType: workspace.type } : {}),
                chatTitle: '',
              }),
            );
          })().catch((error: unknown) => {
            logMainProcessError('Failed to record a usage-limited chat', error);
          }),
        );
      }
      if (resumeReason === 'authentication' && accountScope === 'native') {
        refreshProviderAuthAfterNativeFailure('codex');
        const classification = classifyAgentFailure({
          provider: 'codex',
          accountScope,
          events: [data],
          error: data,
        });
        if (classification) {
          providerAuthEvent = buildProviderAuthFailureEvent(classification);
        }
        void (async (): Promise<void> => {
          const interruptedUserMessageId = activeTurn?.userMessageId;
          const workspace = await resolveWorkspaceRecordingSnapshot(
            opts.projectId,
          );
          await recordUsageLimitedChat(
            buildUsageLimitedEntry({
              interruptedUserMessageId,
              projectId: opts.projectId,
              worktreeId: opts.worktreeId,
              chatId: opts.chatId,
              provider: 'codex',
              detectedAt: Date.now(),
              resumeReason,
              workspaceName: workspace.name,
              ...(workspace.type ? { workspaceType: workspace.type } : {}),
              chatTitle: '',
            }),
          );
        })();
      }
      turnState.recordSessionEvent(eventData);
      if (!isCodexSubagentTerminalEvent(eventData, rootThreadId)) {
        const attentionFailure = noteChatSessionEvent(
          {
            projectId: opts.projectId,
            worktreeId: opts.worktreeId,
            chatId: opts.chatId,
          },
          'codex',
          eventData,
        );
        if (attentionFailure?.kind === 'non_retryable_failure') {
          getAttentionTracker().mark({
            projectId: opts.projectId,
            worktreeId: opts.worktreeId,
            chatId: opts.chatId,
            state: 'blocked',
            reason: 'error',
            sourceId: 'terminal-error',
            ...(attentionFailure.detail
              ? { detail: attentionFailure.detail }
              : {}),
          });
        }
      }
      const sourcedAuthEvent = providerAuthEvent
        ? withFailureSourceScope(providerAuthEvent, data)
        : null;
      const authEvent = sourcedAuthEvent
        ? withTurnMetadata(
            runDescriptor
              ? copyProviderRunProvenance(data, sourcedAuthEvent)
              : sourcedAuthEvent,
            activeTurn,
          )
        : null;
      const deliverRecordedEvent = (): void | Promise<void> => {
        if (typeof eventData === 'object' && eventData !== null) {
          recordEventReceiptTime(eventData, receivedAtMonotonicMs);
        }
        const eventAdmission = onEvent(eventData);
        const eventReceipt =
          eventAdmission && typeof eventAdmission.then === 'function'
            ? eventAdmission
            : undefined;
        const finishProviderOwnedEvidence = (): void => {
          if (!providerOwnedTerminal || !trustedRun) return;
          const identity = activeProviderOwnedEvidence;
          if (
            identity?.generation !== trustedRun.generation ||
            identity.threadId !== trustedRun.threadId ||
            identity.turnId !== trustedRun.turnId
          ) {
            return;
          }
          finishCodexSessionTurn(key, trustedRun.executionUserMessageId);
          activeProviderOwnedEvidence = undefined;
        };
        if (!authEvent) {
          if (!eventReceipt) {
            finishProviderOwnedEvidence();
            return;
          }
          return eventReceipt.finally(finishProviderOwnedEvidence);
        }
        const deliverAuthEvent = (): void | Promise<void> => {
          if (typeof authEvent === 'object' && authEvent !== null) {
            recordEventReceiptTime(authEvent, receivedAtMonotonicMs);
          }
          return onEvent(authEvent);
        };
        const completeAdmission = eventReceipt
          ? eventReceipt.then(deliverAuthEvent)
          : deliverAuthEvent();
        if (
          !completeAdmission ||
          typeof completeAdmission.then !== 'function'
        ) {
          finishProviderOwnedEvidence();
          return completeAdmission;
        }
        return completeAdmission.finally(finishProviderOwnedEvidence);
      };
      return sideAdmissions.length > 0
        ? Promise.all(sideAdmissions).then(deliverRecordedEvent)
        : deliverRecordedEvent();
    };

    const runSession = (): Promise<void> =>
      this._runSession(
        sessionOpts,
        messageQueue,
        (resolver) => {
          waitingForMessage = resolver;
        },
        () => currentThinkingLevel,
        () => currentModel,
        () => currentPlanMode,
        () => currentModelConfig,
        () => currentProposalMode,
        () => destroyed || destroyRequested,
        (message) => {
          activeTurn = message;
          if (message === undefined) return;
          activeTurnStartedAt = Date.now();
          beginCodexSessionTurn(key, message.userMessageId);
          getAttentionTracker().clear(
            opts.projectId,
            opts.worktreeId,
            opts.chatId,
          );
        },
        () => {
          activeTurn = undefined;
        },
        markCodexTurnStarting,
        markCodexTurnFinished,
        clearCodexTurnInProgress,
        beginTurnCancellation,
        emitEvent,
        onTurnLifecycleObservation,
        skillUsage,
        key,
        pluginRouteOwnerId,
        interfacePort,
        () => rootThreadId,
        () => lastExecutionUserMessageId,
        (userMessageId) => {
          lastExecutionUserMessageId = userMessageId;
        },
        (changedClient) => {
          notifySteeringEligibilityChanged(key);
          if (!changedClient || client !== changedClient) return;
          if (changedClient.hasActiveTurn()) {
            clearIdleTimer();
          } else if (!turnInProgress) {
            scheduleIdleClientRelease();
          }
        },
        () => client,
        (next) => {
          const previousClient = client;
          if (previousClient !== next) {
            retireClientSessionOwners(previousClient);
          }
          client = next;
          if (next && previousClient !== next) {
            registerCodexBackgroundClient(next);
          }
          activeIngestionLagOwner = next
            ? (ingestionLagOwners.get(next) ?? null)
            : null;
          notifySteeringEligibilityChanged(key);
        },
        approvalSession,
        () => currentApprovalMode,
        preparedInvocationState,
        managedDelegation,
        shutdownController.signal,
        () => turnPreparationController.signal,
        emitIngestionLagSample,
        (createdClient, owner): void => {
          ingestionLagOwners.set(createdClient, owner);
        },
        retireClientSessionOwners,
        (connectionId) => {
          accountProxyConnectionId = connectionId;
          if (connectionId !== undefined) {
            stopAccountProxySwitches ??= watchAccountProxySwitches(
              key,
              emitEvent,
            );
          }
        },
        () => unregisterSession(key, session),
        turnState,
        async (
          enabled,
        ): Promise<{
          env: Readonly<Record<string, string>>;
          attached: () => void;
        }> => {
          codexAmbient?.dispose();
          codexAmbient = enabled
            ? await openCodexAmbientSecretEnv({
                scope: {
                  projectId: sessionOpts.projectId,
                  worktreeId: sessionOpts.worktreeId,
                  chatId: sessionOpts.chatId,
                },
                getApprovalMode: () => currentApprovalMode,
                restart: (): boolean => {
                  if (!client) return false;
                  releaseClientForReload();
                  return true;
                },
              })
            : null;
          const opened = codexAmbient;
          return {
            env: opened?.env ?? {},
            attached: (): void => opened?.attached(),
          };
        },
      );

    if (managedDelegationEnabled(sessionOpts)) {
      managedInitialization = (async (): Promise<void> => {
        if (__CANOPY_E2E__) {
          const initializationDelayMs = Number.parseInt(
            process.env.CANOPY_E2E_MANAGED_DELEGATION_INITIALIZATION_DELAY_MS ??
              '',
            10,
          );
          if (
            Number.isInteger(initializationDelayMs) &&
            initializationDelayMs > 0 &&
            initializationDelayMs <= 10_000
          )
            await new Promise<void>((resolve) =>
              setTimeout(resolve, initializationDelayMs),
            );
        }
        const { createManagedDelegationSession } =
          await codexProviderHostPort().delegation.loadDelegationService();
        managedDelegation = await createManagedDelegationSession({
          harness: 'codex',
          onTranscript: (delegation, options): void => {
            void Promise.resolve(
              onEvent({
                type: 'canopy_delegation',
                delegation,
                canopy_turn_user_message_id: delegation.parentTurnId,
                ...(options?.replay ? { canopy_replay: true } : {}),
              }),
            ).catch((error: unknown) =>
              logMainProcessWarn(
                '[codex-session] Delegation transcript delivery failed',
                error,
              ),
            );
          },
          sessionKey: key,
          interfacePort,
          currentOptions: () => ({
            ...sessionOpts,
            model: currentModel,
            selectedModel: currentSelectedModel,
            thinkingLevel: currentThinkingLevel,
            modelConfig: currentModelConfig,
            approvalMode: currentApprovalMode,
            planMode: currentPlanMode,
          }),
          currentTurn: () => activeTurn?.userMessageId,
          onActivityChange: (count): void => {
            if (count !== 0) return;
            if (forceClientReleaseAfterDelegation && !turnInProgress) {
              forceClientReleaseAfterDelegation = false;
              releaseClientForReload();
            } else if (releaseClientAfterDelegation) {
              releaseIdleClient();
            }
          },
        });
        if (destroyed || destroyRequested) {
          managedDelegation.detach();
          return;
        }
      })();
    }
    runPromise = managedInitialization
      ? managedInitialization.then(() =>
          destroyed || destroyRequested ? undefined : runSession(),
        )
      : runSession();
    void runPromise.catch((error: unknown) => {
      turnState.markTurnIdle();
      logMainProcessWarn('[codex-session] Managed session failed', error);
      void Promise.resolve(
        emitEvent({
          type: 'error',
          error:
            'The managed session could not start or finish its owned cleanup.',
          ...turnEndStateStamp('managed_session_failed'),
        }),
      ).catch((deliveryError: unknown) =>
        logMainProcessWarn(
          '[codex-session] Failed to report managed session failure',
          deliveryError,
        ),
      );
      disposeSession();
    });
    return session;
  }

  private async _runSession(
    opts: AgentSessionOptions,
    messageQueue: QueuedCodexMessage[],
    setWaiter: (
      resolver: ((msg: QueuedCodexMessage | undefined) => void) | null,
    ) => void,
    getThinkingLevel: () => ThinkingLevel,
    getModel: () => ChatModel | undefined,
    getPlanMode: () => boolean,
    getModelConfig: () => ResolvedAgentModelConfig,
    getProposalMode: () => 'optional' | 'required',
    isDestroyed: () => boolean,
    setActiveTurn: (message: QueuedCodexMessage | undefined) => void,
    clearActiveTurn: () => void,
    markCodexTurnStarting: () => void,
    markCodexTurnFinished: () => void,
    clearCodexTurnInProgress: () => void,
    beginTurnCancellation: () => void,
    onEvent: (data: unknown) => void | Promise<void>,
    onTurnLifecycleObservation: (
      observation: CodexTurnTrackerObservation,
    ) => void,
    skillUsage: CodexSkillUsageTrackerContract,
    key: string,
    pluginRouteOwnerId: string,
    interfacePort: AgentInterfacePort,
    getResumeThreadId: () => string | undefined,
    getLastExecutionUserMessageId: () => string | undefined,
    setLastExecutionUserMessageId: (userMessageId: string) => void,
    onClientSteeringEligibilityChanged: (
      changedClient: CodexAppServerClient | null,
    ) => void,
    getClient: () => CodexAppServerClient | null,
    setClient: (client: CodexAppServerClient | null) => void,
    approvalSession: ApprovalSessionHandle,
    getApprovalMode: () => ApprovalMode,
    preparedInvocationState: {
      runtimeModel?: string;
      extraEnv: Record<string, string> | null;
      threadConfig?: NonNullable<ThreadStartParams['config']>;
    },
    managedDelegation: ManagedDelegationSession | undefined,
    shutdownSignal: AbortSignal,
    getTurnPreparationSignal: () => AbortSignal,
    handleIngestionLagSample: (
      owner: CodexIngestionLagOwner,
      sample: ChatIngestionLag,
    ) => void,
    registerIngestionLagOwner: (
      client: CodexAppServerClient,
      owner: CodexIngestionLagOwner,
    ) => void,
    retireClientSessionOwners: (client: CodexAppServerClient | null) => void,
    setAccountProxyConnectionId: (connectionId: string | undefined) => void,
    unregisterOwnSession: () => void,
    turnState: OwnedTurnState,
    openAmbientSecretEnv: (enabled: boolean) => Promise<{
      env: Readonly<Record<string, string>>;
      attached: () => void;
    }>,
  ): Promise<void> {
    const codeGraphToolsAdvertised =
      opts.codeGraphToolsAdvertised ??
      isCodeGraphAvailableForWorkspace(opts.projectId);
    let resultEmitted = false;
    let terminalAdmissionFailed = false;
    let currentMessage: QueuedCodexMessage | undefined;
    let currentExecutionUserMessageId: string | undefined;
    let appServerExitedDuringTurn = false;
    const emitTerminal = async (
      data: unknown,
      settlePendingSend = false,
    ): Promise<void> => {
      if (!settlePendingSend && getClient()?.hasProviderOwnedTurn()) return;
      const terminalOutcome = readCodexTurnTerminalOutcome(data);
      const executionUserMessageId = currentMessage
        ? currentExecutionUserMessageId
        : undefined;
      if (currentMessage && terminalOutcome !== undefined) {
        recordCodexTurnEnd(key, {
          ...(executionUserMessageId !== undefined
            ? { turnUserMessageId: executionUserMessageId }
            : {}),
          outcome: terminalOutcome,
          endedAtMs: Date.now(),
        });
        if (executionUserMessageId !== undefined)
          onTurnLifecycleObservation({
            type: 'execution-ended',
            userMessageId: executionUserMessageId,
            status: terminalOutcome,
          });
      }
      try {
        const anchoredData =
          executionUserMessageId && isRecord(data)
            ? {
                ...data,
                canopy_turn_user_message_id: executionUserMessageId,
              }
            : data;
        await onEvent(anchoredData);
      } catch (error) {
        terminalAdmissionFailed = true;
        throw error;
      } finally {
        if (currentMessage && terminalOutcome !== undefined) {
          finishCodexSessionTurn(key, executionUserMessageId);
        }
      }
    };
    let hasRetriedUnknownDynamicTool = false;
    const ledgerTarget: LedgerChatTarget = {
      projectId: opts.projectId,
      worktreeId: opts.worktreeId,
      chatId: opts.chatId,
      assistantMode: opts.assistantMode,
    };
    const ledgerToolNames =
      opts.assistantMode === 'app-advisor'
        ? getAppAdvisorLedgerToolNames('codex')
        : undefined;
    const ledger: { decided: boolean; tools: LedgerChatToolsSession | null } = {
      decided: false,
      tools: null,
    };
    let codexStandaloneInvocationEntries: InvocationTokenInventoryEntry[] = [];
    const incompatibleReasoningRetriedThreadIds = new Set<string>();
    const staleProxyRouteRetriedThreadIds = new Set<string>();
    const recordCodexProcessDiagnostic = (diagnostic: {
      kind:
        | 'codex_process_started'
        | 'codex_process_exit'
        | 'codex_process_error'
        | 'codex_process_recovery';
      pid?: number;
      exitCode?: number | null;
      signal?: NodeJS.Signals | null;
      stderrTail?: string;
      stderrTruncated?: boolean;
      uptimeMs?: number | null;
      codexClientCount?: number;
      codexActiveTurnCount?: number;
      recoveryScheduled?: boolean;
      recoveryStatus?: 'succeeded' | 'failed';
      recoveryStrategy?:
        | 'restarted'
        | 'reconciled'
        | 'reattached'
        | 'replayed'
        | 'continued';
      error?: string;
    }): void => {
      getExecutionObservabilityIngest().recordSessionDiagnostic({
        version: 1,
        timestamp: new Date().toISOString(),
        kind: diagnostic.kind,
        sessionKey: key,
        projectId: opts.projectId,
        worktreeId: opts.worktreeId,
        chatId: opts.chatId,
        providerType: 'codex',
        ...(getModel() ? { model: getModel() } : {}),
        ...(typeof diagnostic.pid === 'number' ? { pid: diagnostic.pid } : {}),
        ...(typeof diagnostic.exitCode !== 'undefined'
          ? { exitCode: diagnostic.exitCode }
          : {}),
        ...(typeof diagnostic.signal !== 'undefined'
          ? { signal: diagnostic.signal }
          : {}),
        ...(diagnostic.stderrTail ? { stderrTail: diagnostic.stderrTail } : {}),
        ...(typeof diagnostic.stderrTruncated === 'boolean'
          ? { stderrTruncated: diagnostic.stderrTruncated }
          : {}),
        ...(typeof diagnostic.uptimeMs !== 'undefined'
          ? { uptimeMs: diagnostic.uptimeMs }
          : {}),
        ...(typeof diagnostic.codexClientCount === 'number'
          ? { codexClientCount: diagnostic.codexClientCount }
          : {}),
        ...(typeof diagnostic.codexActiveTurnCount === 'number'
          ? { codexActiveTurnCount: diagnostic.codexActiveTurnCount }
          : {}),
        ...(typeof diagnostic.recoveryScheduled === 'boolean'
          ? { recoveryScheduled: diagnostic.recoveryScheduled }
          : {}),
        ...(diagnostic.recoveryStatus
          ? { recoveryStatus: diagnostic.recoveryStatus }
          : {}),
        ...(diagnostic.recoveryStrategy
          ? { recoveryStrategy: diagnostic.recoveryStrategy }
          : {}),
        ...(diagnostic.error ? { error: diagnostic.error } : {}),
      });
    };

    try {
      let workspaceEnvironmentProfile: CodexRuntimeEnvironmentProfile | null =
        null;
      let resolvedMcpServersConfig:
        | ResolvedPlugins['codexMcpServers']
        | undefined;
      let selectedCapabilityRoots: ResolvedPlugins['selectedCapabilityRoots'] =
        [];
      let codexConfigArgs: string[] | undefined;
      let aiCreditsRoutingApplied = false;
      let initialGatewaySelection: string | undefined;
      let accountProxyRoutingApplied = false;
      setAccountProxyConnectionId(undefined);
      const gatewayTurnModels = new Map<
        string,
        {
          gatewayModel: string;
          supportedThinkingLevels: readonly ThinkingLevel[];
        }
      >();
      let initialThreadId =
        opts.assistantMode === 'pipeline-editor'
          ? undefined
          : (getResumeThreadId() ?? opts.sdkSessionId);
      let forceMaterializeOnResume = false;
      let repairCallIdsForThreadId: string | undefined;
      let attemptedCallIdRepair = false;

      const applyAiCreditsRouting = async (): Promise<void> => {
        if (
          opts.requiredAccountProxyConnectionId &&
          (this.providerType === 'ollama' ||
            isAiCreditsChosenOverAccountProxy(
              opts.aiCreditsRouting,
              opts.subscriptionBillingOverride,
            ) ||
            opts.accountProxyRouting === 'off' ||
            isGatewayOnlyModel(getModel() ?? opts.model))
        )
          throw new Error(
            'The account proxy connection for this continuation is unavailable.',
          );
        if (
          !accountProxyRoutingApplied &&
          this.providerType !== 'ollama' &&
          !isAiCreditsChosenOverAccountProxy(
            opts.aiCreditsRouting,
            opts.subscriptionBillingOverride,
          ) &&
          opts.accountProxyRouting !== 'off'
        ) {
          const accountProxyRoute = await resolveAccountProxySessionRoute({
            harness: 'codex',
            requiredConnectionId: opts.requiredAccountProxyConnectionId,
            signal: AbortSignal.any([
              shutdownSignal,
              getTurnPreparationSignal(),
            ]),
            model: getModel() ?? opts.model,
            sessionId: key,
            resolveWorkOwner: () => resolveSessionWorkOwner(opts),
          });
          if (accountProxyRoute?.codexConfig) {
            preparedInvocationState.threadConfig = mergeCodexConfig(
              preparedInvocationState.threadConfig,
              accountProxyRoute.codexConfig,
            );
            setAccountProxyConnectionId(
              accountProxyRoute.accountKey.slice('account-proxy:'.length),
            );
            accountProxyRoutingApplied = true;
          }
        }
        const accountProxyServes =
          accountProxyRoutingApplied &&
          !isGatewayOnlyModel(getModel() ?? opts.model);
        recordSessionAccountProxyRoute(key, accountProxyServes);
        if (accountProxyServes) {
          await emitAiCreditsRoutingStatus(
            onEvent,
            this.providerType,
            false,
            true,
          );
          return;
        }
        const aiCreditsRouting = await resolveCodexAiCreditsRouting(
          { ...opts, model: getModel() ?? opts.model },
          onEvent,
        );
        if (aiCreditsRouting === AI_CREDITS_BACKSTOP_ABORT) {
          await emitAiCreditsRoutingStatus(onEvent, 'codex', false);
          throw new Error(AI_CREDITS_BACKSTOP_ABORT_ERROR);
        }
        if (aiCreditsRouting) {
          preparedInvocationState.threadConfig = mergeCodexConfig(
            preparedInvocationState.threadConfig,
            aiCreditsRouting.config,
          );
          aiCreditsRoutingApplied = true;
          initialGatewaySelection = aiCreditsRouting.selectedModel;
          if (aiCreditsRouting.modelCatalogPath) {
            codexConfigArgs = [
              ...(codexConfigArgs ?? []),
              '-c',
              `model_catalog_json=${JSON.stringify(
                aiCreditsRouting.modelCatalogPath,
              )}`,
            ];
          }
          gatewayTurnModels.set(aiCreditsRouting.selectedModel, {
            gatewayModel: aiCreditsRouting.gatewayModel,
            supportedThinkingLevels: aiCreditsRouting.supportedThinkingLevels,
          });
        }
        recordSessionNativeLogin(
          key,
          this.providerType === 'codex' && !aiCreditsRoutingApplied,
        );
        await emitAiCreditsRoutingStatus(
          onEvent,
          this.providerType,
          aiCreditsRoutingApplied,
        );
      };

      const ensureClient = async (
        currentUserMessageId?: string,
      ): Promise<CodexAppServerClient> => {
        if (
          preparedInvocationState.extraEnv !== null &&
          !aiCreditsRoutingApplied &&
          isGatewayOnlyModel(getModel() ?? opts.model)
        ) {
          await applyAiCreditsRouting();
          if (aiCreditsRoutingApplied) {
            const staleClient = getClient();
            if (staleClient) {
              initialThreadId = staleClient.getThreadId() ?? initialThreadId;
              retireClientSessionOwners(staleClient);
              staleClient.dispose();
              setClient(null);
            }
          }
        }

        const staleSandboxClient = getClient();
        if (staleSandboxClient?.needsSandboxReopen(getApprovalMode())) {
          initialThreadId = staleSandboxClient.getThreadId() ?? initialThreadId;
          retireClientSessionOwners(staleSandboxClient);
          staleSandboxClient.dispose();
          setClient(null);
        }

        const existingClient = getClient();
        if (existingClient) {
          return existingClient;
        }

        let forkSeedItems: JsonValue[] | undefined;
        if (
          !initialThreadId &&
          !getResumeThreadId() &&
          opts.assistantMode !== 'pipeline-editor'
        ) {
          let nativeForkError: Error | undefined;
          try {
            initialThreadId = await waitForPendingCodexFork(
              opts,
              getTurnPreparationSignal(),
            );
          } catch (error) {
            getTurnPreparationSignal().throwIfAborted();
            if (shutdownSignal.aborted || isDestroyed()) throw error;
            nativeForkError =
              error instanceof Error ? error : new Error(String(error));
          }
          if (!initialThreadId) {
            const continuation = await loadCodexForkContinuation({
              projectId: opts.projectId,
              worktreeId: opts.worktreeId,
              chatId: opts.chatId,
              excludeMessageId: currentUserMessageId,
            });
            if (!continuation && nativeForkError) throw nativeForkError;
            if (continuation && 'threadId' in continuation)
              initialThreadId = continuation.threadId;
            else if (continuation) forkSeedItems = continuation.seedItems;
          }
          getTurnPreparationSignal().throwIfAborted();
          if (isDestroyed()) throw new Error(SESSION_DESTROYED_ERROR_MESSAGE);
        }

        if (preparedInvocationState.extraEnv === null) {
          workspaceEnvironmentProfile = resolveCodexRuntimeEnvironmentProfile({
            runtime: 'agent',
            workspaceId: opts.projectId,
          });
          let nextExtraEnv = { ...workspaceEnvironmentProfile.environment };

          const pluginContext = await resolveEffectiveChatPluginContext(
            opts.pluginSelections,
            opts,
            opts.applyGlobalPluginDefaults,
          );
          const effectiveSelections = pluginContext.selections;
          if (this.providerType === 'codex') {
            codexStandaloneInvocationEntries =
              await resolveCodexStandaloneInvocationEntries(
                effectiveSelections,
              );
          }
          const hasPluginSelections =
            hasAnySelections(effectiveSelections) ||
            opts.packageOverlay !== undefined;
          const codexMockProvider = resolveCodexMockAppServerOverride();
          if (codexMockProvider) {
            nextExtraEnv = { ...nextExtraEnv, ...codexMockProvider.env };
            codexConfigArgs = codexMockProvider.configArgs;
          }
          if (!codexMockProvider && this.prepareInvocation) {
            const prepared = await this.prepareInvocation(
              getModel() ?? opts.model,
              'session-start',
            );
            preparedInvocationState.runtimeModel = prepared.runtimeModel;
            nextExtraEnv = {
              ...nextExtraEnv,
              ...(prepared.envOverride ?? {}),
            };
            preparedInvocationState.threadConfig = mergeCodexConfig(
              preparedInvocationState.threadConfig,
              prepared.codexConfig,
            );
          }
          if (hasPluginSelections) {
            let stopPluginTimer: (() => void) | null = null;
            try {
              turnState.recordSessionEvent({
                type: 'phase',
                phase: 'codex.resolve_plugins',
              });
              stopPluginTimer = createSessionPhaseTimer(
                key,
                'codex.resolve_plugins',
              );
              let lastError: unknown;
              let resolved: ResolvedPlugins | null = null;
              const mcpHttpProxyService = getMcpHttpProxyService();
              for (
                let attempt = 0;
                attempt <= CODEX_PLUGIN_RESOLUTION_RETRY_DELAYS_MS.length;
                attempt += 1
              ) {
                try {
                  const candidate = await resolvePlugins(
                    effectiveSelections,
                    opts.projectId,
                    opts.worktreeId,
                    opts.chatId,
                    {
                      purpose: 'codex-session',
                      installExternalPlugins: false,
                      enableHttpMcpProxy: true,
                      mcpHttpProxyService,
                      mcpStdioBroker: getCodexRuntimeService(),
                      sessionId: pluginRouteOwnerId,
                      ...(opts.packageOverlay
                        ? { packageOverlay: opts.packageOverlay }
                        : {}),
                      ...unattendedPluginOptions(opts),
                      ...(pluginContext.preferences
                        ? { preferences: pluginContext.preferences }
                        : {}),
                    },
                  );
                  resolved = candidate;
                  break;
                } catch (error: unknown) {
                  if (isSessionDestroyedError(error)) {
                    throw error;
                  }
                  lastError = error;
                  mcpHttpProxyService.unregisterRoutesForSession(
                    pluginRouteOwnerId,
                  );
                  const retryDelay =
                    CODEX_PLUGIN_RESOLUTION_RETRY_DELAYS_MS[attempt];
                  if (retryDelay === undefined) {
                    break;
                  }
                  recordPluginResolutionRetry(
                    turnState,
                    'resolution_error',
                    attempt + 1,
                    retryDelay,
                    error,
                  );
                  await delay(retryDelay, shutdownSignal);
                  if (isDestroyed()) {
                    throw new Error(SESSION_DESTROYED_ERROR_MESSAGE);
                  }
                }
              }
              if (isDestroyed()) {
                throw new Error(SESSION_DESTROYED_ERROR_MESSAGE);
              }
              if (!resolved) {
                const message = `Failed to resolve Codex plugins before session start: ${formatUnknownError(lastError)}`;
                throw new Error(message);
              }
              selectedCapabilityRoots = resolved.selectedCapabilityRoots;
              resolvedMcpServersConfig =
                Object.keys(resolved.codexMcpServers).length > 0
                  ? resolved.codexMcpServers
                  : undefined;
              for (const warning of resolved.warnings) {
                // eslint-disable-next-line no-console
                console.warn('[codex-plugin-resolver]', warning);
              }
              turnState.recordSessionEvent({
                type: 'phase',
                phase: 'codex.resolve_plugins.complete',
                timings: resolved.timings,
              });
            } catch (error: unknown) {
              if (!isSessionDestroyedError(error)) {
                // eslint-disable-next-line no-console
                console.error(
                  '[codex-plugin-resolver] Failed to resolve plugins:',
                  error,
                );
              }
              throw error;
            } finally {
              stopPluginTimer?.();
            }
          }
          await applyAiCreditsRouting();

          const nativeMemoryConfig = codexNativeMemoryThreadConfig(
            await readLocalMemoryEnabledPreference(),
          );
          if (Object.keys(nativeMemoryConfig).length > 0) {
            preparedInvocationState.threadConfig = {
              ...(preparedInvocationState.threadConfig ?? {}),
              ...nativeMemoryConfig,
            };
          }

          preparedInvocationState.extraEnv = nextExtraEnv;
        }

        if (!ledger.decided) {
          const resumeThreadId = getResumeThreadId() ?? initialThreadId;
          ledger.tools =
            mayExposeLedgerTools(ledgerTarget) &&
            (resumeThreadId === undefined ||
              (await hasCodexCapabilityRecord(resumeThreadId)))
              ? await openLedgerChatTools({
                  target: ledgerTarget,
                  harness: 'codex',
                  ...(ledgerToolNames ? { toolNames: ledgerToolNames } : {}),
                  readSettings: () => ({
                    model: getModel() ?? opts.model ?? null,
                    thinkingEffort: getThinkingLevel(),
                    planMode: getPlanMode(),
                  }),
                  ...(opts.selectedRepoId
                    ? { selectedRepoId: opts.selectedRepoId }
                    : {}),
                })
              : null;
          managedDelegation?.setLedgerTools(ledger.tools ?? undefined);
          ledger.decided = true;
          if (isDestroyed()) throw new Error(SESSION_DESTROYED_ERROR_MESSAGE);
        }
        const includeChatVisuals = chatVisualsEligible({
          providerType: this.providerType,
          surface: isCoworkWorkspace(opts.projectId)
            ? 'codex-cowork'
            : 'codex-worktree',
          assistantMode: opts.assistantMode,
        });
        const includeSecretRequests =
          this.providerType === 'codex' &&
          (opts.assistantMode ?? 'default') === 'default' &&
          opts.executionContext === undefined;
        const canopyRuntime: CanopyInjectedToolRuntime = {
          authorizeInstalledItemUninstall: (request, context) =>
            authorizeInstalledItemUninstall(approvalSession, request, context),
          ...(includeSecretRequests
            ? {
                requestSecrets: (input, requestOptions) =>
                  interfacePort.broker.requestSecrets(
                    {
                      scope: {
                        projectId: opts.projectId,
                        worktreeId: opts.worktreeId,
                        chatId: opts.chatId,
                      },
                      sessionKey: key,
                      providerType: 'codex',
                      getApprovalMode,
                      onAwaitingUser: (): void =>
                        turnState.markTurnAwaitingUser(),
                      ...((getModel() ?? opts.model)
                        ? { model: getModel() ?? opts.model }
                        : {}),
                    },
                    input,
                    requestOptions,
                  ),
                ...agentSecretUseTools({
                  scope: {
                    projectId: opts.projectId,
                    worktreeId: opts.worktreeId,
                    chatId: opts.chatId,
                  },
                  root: opts.cwd,
                  agentName: 'Codex',
                }),
              }
            : {}),
          ...(includeChatVisuals
            ? {
                showVisual: createShowVisualHost({
                  projectId: opts.projectId,
                  worktreeId: opts.worktreeId,
                  chatId: opts.chatId,
                  cwd: opts.cwd,
                }),
              }
            : {}),
          deferredToolsRuntime: {
            scope: {
              projectId: opts.projectId,
              worktreeId: opts.worktreeId,
              chatId: opts.chatId,
            },
            providerType: 'codex',
            interfaceMode: 'canopy',
            assistantMode: opts.assistantMode,
            pluginSelections: opts.pluginSelections,
            allowed: opts.deferredToolsAllowed !== false,
          },
          requestUserAnswers: (questions, requestOptions) =>
            interfacePort.broker.requestUserAnswers({
              sessionKey: key,
              projectId: opts.projectId,
              worktreeId: opts.worktreeId,
              chatId: opts.chatId,
              questions,
              toolUseId: requestOptions?.toolUseId,
              providerType: 'codex',
              model: getModel() ?? opts.model,
              onAwaitingUser: (): void => turnState.markTurnAwaitingUser(),
              askUserTimeoutMs: ASK_USER_TIMEOUT_MS,
              signal: requestOptions?.signal,
            }),
          loadScriptOutput: ({ scriptId, repo, maxLines }) =>
            loadWorktreeScriptOutput({
              projectId: opts.projectId,
              worktreeId: opts.worktreeId,
              scriptId,
              repo,
              maxLines,
            }),
          ...(!isCoworkWorkspace(opts.projectId) ? { loadGitPreferences } : {}),
          saveLocalMemory: (request) =>
            saveLocalMemory({
              projectId: opts.projectId,
              worktreeId: opts.worktreeId,
              chatId: opts.chatId,
              sessionId: getResumeThreadId() ?? initialThreadId,
              provider: 'codex',
              ...request,
            }),
          searchChats: (request) =>
            searchChats({
              ...request,
              projectId: opts.projectId,
              worktreeId: opts.worktreeId,
              chatId: opts.chatId,
            }),
          readChatExcerpt: (request) =>
            readChatExcerpt({
              ...request,
              projectId: opts.projectId,
              worktreeId: opts.worktreeId,
              chatId: opts.chatId,
            }),
          searchLocalMemory: (request) =>
            searchLocalMemory({
              projectId: opts.projectId,
              worktreeId: opts.worktreeId,
              ...request,
            }),
          loadPipelineYaml: (request) =>
            loadWorktreePipelineYaml({
              projectId: opts.projectId,
              worktreeId: opts.worktreeId,
              ...request,
            }),
          ...(opts.assistantMode !== 'app-advisor' &&
          opts.assistantMode !== 'pipeline-editor'
            ? {
                ...(hasInterfaceTool(opts.interfaceTools, 'ui.show_files')
                  ? {
                      showFiles: (files) =>
                        requestShowFilesThroughLease({
                          files,
                          target: {
                            projectId: opts.projectId,
                            worktreeId: opts.worktreeId,
                          },
                          origin: {
                            projectId: opts.projectId,
                            worktreeId: opts.worktreeId,
                            chatTabId: opts.chatId,
                          },
                          cwd: opts.cwd,
                        }),
                    }
                  : {}),
                getFileComments: ({ threadId }) =>
                  getFileCommentsInSession({
                    projectId: opts.projectId,
                    worktreeId: opts.worktreeId,
                    ...(threadId !== undefined ? { threadId } : {}),
                  }),
                respondToFileComment: ({ threadId, body, resolve }) =>
                  respondToFileCommentInSession({
                    projectId: opts.projectId,
                    worktreeId: opts.worktreeId,
                    threadId,
                    body,
                    resolve: resolve ?? false,
                  }),
              }
            : {}),
          ...(opts.assistantMode !== 'app-advisor' &&
          opts.assistantMode !== 'pipeline-editor'
            ? {
                worktreeActionRuntime: interfacePort.worktreeActionRuntime({
                  projectId: opts.projectId,
                  worktreeId: opts.worktreeId,
                  chatId: opts.chatId,
                  cwd: opts.cwd,
                  ...(opts.selectedRepoId
                    ? { repoId: opts.selectedRepoId }
                    : {}),
                  ...artifactRepublishRuntimeFields(opts),
                  ...(isCoworkWorkspace(opts.projectId)
                    ? { executionScope: 'directory' as const }
                    : {}),
                }),
                worktreeWatcherRuntime: {
                  projectId: opts.projectId,
                  worktreeId: opts.worktreeId,
                  chatId: opts.chatId,
                  chatTurn: true,
                },
                botModeChat: {
                  projectId: opts.projectId,
                  worktreeId: opts.worktreeId,
                  chatId: opts.chatId,
                  chatTurn: true,
                },
                ...(!isCoworkWorkspace(opts.projectId)
                  ? {
                      codeGraphRuntime: {
                        projectId: opts.projectId,
                        worktreeId: opts.worktreeId,
                      },
                    }
                  : {}),
                autoArchiveChat: {
                  projectId: opts.projectId,
                  worktreeId: opts.worktreeId,
                  chatId: opts.chatId,
                },
              }
            : {}),
          ...(ledger.tools ? { ledgerRuntime: ledger.tools } : {}),
        };
        const toolSchemaProfile = resolveGatewayToolSchemaProfile(
          getModel() ?? opts.model,
          aiCreditsRoutingApplied,
        );
        const reasoningRouteFamily = resolveCodexReasoningRouteFamily(
          getModel() ?? opts.model,
          aiCreditsRoutingApplied,
          this.providerType,
        );
        const dynamicTools = buildCodexSessionDynamicToolSpecs({
          assistantMode: opts.assistantMode,
          workspaceMode: isCoworkWorkspace(opts.projectId)
            ? 'cowork'
            : 'worktree',
          includeCodeGraph: codeGraphToolsAdvertised,
          includeChatVisuals,
          includeLedger: ledger.tools !== null,
          includeAppAdvisorMemory: opts.appAdvisorMemoryTools === true,
          includeAppAdvisorDecision: opts.appAdvisorDecisionTool === true,
          includeAppAdvisorWork: opts.appAdvisorWorkTools === true,
          includeSecretRequests,
          interfaceTools: opts.interfaceTools ?? [],
          toolSchemaProfile,
          scope: { projectId: opts.projectId, worktreeId: opts.worktreeId },
        });
        if (managedDelegation)
          dynamicTools.push(...managedDelegation.codexTools);

        getTurnPreparationSignal().throwIfAborted();
        const createdApprovalMode = getApprovalMode();
        const ingestionLagOwner: CodexIngestionLagOwner = {
          client: null,
          hasPositiveSample: false,
          retired: false,
        };
        const retainedExecutionUserMessageId = getLastExecutionUserMessageId();
        const contextWindowModel = getModel() ?? opts.model;
        const contextWindowSetting = getModelConfig().contextWindow;
        const contextWindowRoute = buildCodexSpeedRouteFacts({
          selectedModel: contextWindowModel ?? null,
          runtimeModel:
            preparedInvocationState.runtimeModel ?? contextWindowModel ?? null,
          harness: 'codex',
          providerType: this.providerType,
          gateway: aiCreditsRoutingApplied
            ? codexSpeedGatewayForOrigin(
                resolveGatewayModelEntry(contextWindowModel)?.origin,
              )
            : null,
          codexConfig: preparedInvocationState.threadConfig ?? null,
          environment: preparedInvocationState.extraEnv,
          mockProvider: Boolean(resolveCodexMockAppServerOverride()),
        });
        const contextWindow = await resolveCodexContextWindowConfig(
          contextWindowSetting,
          contextWindowRoute,
        );
        getTurnPreparationSignal().throwIfAborted();
        const ambient = await openAmbientSecretEnv(includeSecretRequests);
        const ambientEnv = ambient.env;
        getTurnPreparationSignal().throwIfAborted();
        const clientEnv = {
          ...(preparedInvocationState.extraEnv ?? {}),
          ...ambientEnv,
        };
        let constructingClient: CodexAppServerClient | null = null;
        const nextClient = new CodexAppServerClient({
          cwd: opts.cwd,
          projectId: opts.projectId,
          worktreeId: opts.worktreeId,
          chatId: opts.chatId,
          sessionKey: key,
          initialThreadId: getResumeThreadId() ?? initialThreadId,
          ...(opts.nativeHistory ? { nativeHistory: opts.nativeHistory } : {}),
          ...(retainedExecutionUserMessageId
            ? {
                initialExecutionUserMessageId: retainedExecutionUserMessageId,
              }
            : {}),
          onEvent,
          onTurnLifecycleObservation,
          onProviderEventDropped: (drop): void => {
            recordChatEventDropped({
              ...drop,
              projectId: opts.projectId,
              worktreeId: opts.worktreeId,
              chatId: opts.chatId,
              providerType: 'codex',
            });
          },
          providerContractGuard: createCodexContractGuard(
            {
              sessionKey: key,
              projectId: opts.projectId,
              worktreeId: opts.worktreeId,
              chatId: opts.chatId,
            },
            (diagnostic) => {
              getExecutionObservabilityIngest().recordSessionDiagnostic(
                diagnostic,
              );
            },
          ),
          onSteeringEligibilityChanged: (): void => {
            onClientSteeringEligibilityChanged(constructingClient);
          },
          onIngestionLagChange: (change: CodexIngestionLagChange): void => {
            getExecutionObservabilityIngest().recordSessionDiagnostic({
              version: 1,
              timestamp: new Date().toISOString(),
              kind: 'ingestion_lag',
              sessionKey: key,
              projectId: opts.projectId,
              worktreeId: opts.worktreeId,
              chatId: opts.chatId,
              providerType: 'codex',
              outcome: change.outcome,
              lagMs: change.lagMs,
              peakLagMs: change.peakLagMs,
              episodeMs: change.episodeMs,
              thresholdMs: change.thresholdMs,
              source: change.source,
            });
          },
          onIngestionLagSample: (sample: ChatIngestionLag): void => {
            handleIngestionLagSample(ingestionLagOwner, sample);
          },
          requestUserAnswers: interfacePort.broker.requestUserAnswers,
          extraEnv: Object.keys(clientEnv).length > 0 ? clientEnv : undefined,
          spawnProfile: {
            ...(preparedInvocationState.extraEnv ||
            Object.keys(ambientEnv).length > 0
              ? { environment: clientEnv }
              : {}),
            ...(codexConfigArgs ? { configArgs: codexConfigArgs } : {}),
            logicalWorkspaceEnvironmentId:
              workspaceEnvironmentProfile?.logicalWorkspaceEnvironmentId ??
              `agent:${opts.projectId}`,
            ...(workspaceEnvironmentProfile?.secretVersionFingerprint
              ? {
                  secretVersionFingerprint:
                    workspaceEnvironmentProfile.secretVersionFingerprint,
                }
              : {}),
            ...(resolveCodexMockAppServerOverride()
              ? { mockProviderId: 'canopy-e2e' }
              : {}),
          },
          mcpServersConfig: resolvedMcpServersConfig,
          mcpAuthorityIds:
            getMcpHttpProxyService().getCodexCapabilityAuthorityIds(
              resolvedMcpServersConfig ?? {},
            ),
          legacyMcpAuthorityIds:
            getMcpHttpProxyService().getLegacyCodexCapabilityAuthorityIds(
              resolvedMcpServersConfig ?? {},
            ),
          threadConfig: {
            ...preparedInvocationState.threadConfig,
            ...contextWindow.config,
            'features.goals': false,
            ...(managedDelegation
              ? {
                  'features.multi_agent': false,
                  'features.multi_agent_v2': false,
                }
              : {}),
          },
          selectedCapabilityRoots,
          capabilityStore: getDesktopCodexCapabilityStore(),
          fallbackSeedItems: forkSeedItems,
          fallbackSeedItemsLoader: (): Promise<JsonValue[]> =>
            loadPersistedCodexFallbackSeedItems({
              projectId: opts.projectId,
              worktreeId: opts.worktreeId,
              chatId: opts.chatId,
              ...(currentUserMessageId
                ? { excludeMessageId: currentUserMessageId }
                : {}),
            }).catch(() => []),
          seedNewThreadFromFallback:
            Boolean(opts.codexReconstructionSeedId) ||
            forkSeedItems !== undefined,
          forceMaterializeOnResume,
          ...(codexConfigArgs && codexConfigArgs.length > 0
            ? { configArgs: codexConfigArgs }
            : {}),
          multiAgentEnabled: managedDelegation
            ? false
            : opts.codexMultiAgentEnabled,
          maxConcurrentSubagents: opts.codexMaxConcurrentSubagents,
          developerInstructions: appendPluginMcpDiscoveryInstructions(
            [
              opts.systemPromptAppend,
              managedDelegation?.systemPromptGuidance,
              ledger.tools?.systemPrompt(),
            ]
              .filter((part): part is string => Boolean(part))
              .join('\n\n') || undefined,
            resolvedMcpServersConfig,
          ),
          ...(ledger.tools
            ? {
                planModeDeveloperInstructionsAddendum:
                  buildLedgerPlanModeInstruction('codex', ledgerToolNames),
              }
            : {}),
          dynamicTools,
          toolSchemaProfile,
          reasoningRouteFamily,
          modelConfig: getModelConfig,
          approvalSession,
          approvalMode: createdApprovalMode,
          onAwaitingUser: (): void => turnState.markTurnAwaitingUser(),
          ...(managedDelegation
            ? {
                onDynamicToolResultAccepted: (call: {
                  callId: string;
                  threadId: string;
                  turnId: string;
                }): void => {
                  managedDelegation.parent.acknowledgeTool(
                    call.callId,
                    `codex:${call.threadId}:${call.turnId}:${call.callId}`,
                    call.turnId,
                  );
                },
              }
            : {}),
          dynamicToolCallHandler: async (
            params,
            requestOptions,
          ): Promise<
            Awaited<ReturnType<typeof handleCanopyDynamicToolCall>>
          > => {
            const toolName = params.tool;
            if (
              opts.assistantMode === 'app-advisor' &&
              opts.appAdvisorRuntime &&
              toolName === APP_ADVISOR_TOOL_REGISTRY.watch_command.codexToolName
            ) {
              return handleAppAdvisorDynamicToolCall(
                params,
                opts.appAdvisorRuntime,
                requestOptions,
              );
            }
            const watchedCommand =
              toolName ===
              CANOPY_INJECTED_TOOL_REGISTRY.watch_command.codexToolName
                ? codexProviderHostPort()
                    .tools.getCanopyToolDefinitions()
                    .parseWatchCommand(params.arguments)
                : undefined;
            const commandInput = watchedCommand?.success
              ? watchedCommand.data
              : undefined;
            const requestsSecrets =
              toolName ===
                CANOPY_INJECTED_TOOL_REGISTRY.request_secrets.codexToolName ||
              toolName ===
                CANOPY_INJECTED_TOOL_REGISTRY.run_with_secrets.codexToolName ||
              toolName ===
                CANOPY_INJECTED_TOOL_REGISTRY.write_secrets_file.codexToolName;
            const outcome = requestsSecrets
              ? null
              : await approvalSession.check(
                  commandInput
                    ? {
                        kind: 'command',
                        command: commandInput.command,
                        cwd: opts.cwd,
                      }
                    : { kind: 'tool', toolName },
                  {
                    title: `Use ${toolName}?`,
                    ...(commandInput
                      ? {
                          description: `Repeated command in ${opts.cwd}. Limits: ${JSON.stringify(params.arguments)}; 60-second timeout per attempt.`,
                        }
                      : {}),
                    details: commandInput
                      ? {
                          kind: 'command',
                          command: commandInput.command,
                        }
                      : {
                          kind: 'tool',
                          toolName,
                          inputSummary: JSON.stringify(params.arguments),
                        },
                    ...(!commandInput
                      ? { suggestedTarget: { kind: 'tool' as const, toolName } }
                      : {}),
                    toolUseId: `codex-${params.callId}`,
                  },
                );
            if (requestOptions?.signal?.aborted) {
              return {
                contentItems: [
                  {
                    type: 'inputText',
                    text: 'The dynamic tool call was cancelled before dispatch.',
                  },
                ],
                success: false,
              };
            }
            if (outcome?.decision === 'deny') {
              const response = {
                contentItems: [
                  {
                    type: 'inputText' as const,
                    text:
                      outcome.message ??
                      `Dynamic tool ${toolName} was denied by the approval policy.`,
                  },
                ],
                success: false,
              };
              if (outcome.stopTurn) {
                beginTurnCancellation();
                setImmediate(() => {
                  void nextClient.interruptTurn().catch(() => undefined);
                });
              }
              return response;
            }
            if (
              managedDelegation &&
              (isWatchDelegatesCompatibilityName(toolName, 'codex') ||
                managedDelegation.ownsTool(toolName))
            ) {
              const target = nextClient.getActiveTurnInterruptTarget();
              const result = await managedDelegation.parent.invokeCodex(
                toolName,
                params.arguments,
                {
                  callId: params.callId,
                  turnId: params.turnId,
                  threadId: params.threadId,
                  ...(requestOptions?.signal !== undefined
                    ? { signal: requestOptions.signal }
                    : {}),
                },
                target?.threadId,
                target?.turnId ?? undefined,
              );
              return {
                contentItems: [
                  { type: 'inputText', text: JSON.stringify(result) },
                ],
                success: result.ok,
              };
            }
            return opts.assistantMode === 'app-advisor' &&
              opts.appAdvisorRuntime
              ? handleAppAdvisorDynamicToolCall(
                  params,
                  opts.appAdvisorRuntime,
                  {
                    ...requestOptions,
                    ...(ledger.tools ? { ledgerRuntime: ledger.tools } : {}),
                    interfaceTools: opts.interfaceTools ?? [],
                    ...(opts.appAdvisorMemoryTools === true
                      ? {
                          memoryTools: {
                            provider: opts.providerType ?? 'codex',
                          },
                        }
                      : {}),
                    ...(opts.appAdvisorDecisionTool === true
                      ? { decisionTool: true }
                      : {}),
                    ...(opts.appAdvisorWorkTools === true
                      ? { workTools: true }
                      : {}),
                  },
                )
              : opts.assistantMode === 'pipeline-editor' &&
                  opts.pipelineEditorRuntime
                ? handlePipelineEditorDynamicToolCall(
                    params,
                    opts.pipelineEditorRuntime,
                    requestOptions,
                  )
                : handleCanopyDynamicToolCall(
                    params,
                    canopyRuntime,
                    requestOptions,
                  );
          },
          onProcessStarted: (pid): void => {
            recordCodexProcessDiagnostic({
              kind: 'codex_process_started',
              pid,
            });
          },
          onProcessExit: (details): void => {
            recordCodexProcessDiagnostic({
              kind: 'codex_process_exit',
              ...(details.pid !== null ? { pid: details.pid } : {}),
              exitCode: details.code,
              signal: details.signal,
              stderrTail: details.stderrTail,
              stderrTruncated: details.stderrTruncated,
              uptimeMs: details.uptimeMs,
              codexClientCount: details.clientCount,
              codexActiveTurnCount: details.activeTurnCount,
              recoveryScheduled: details.recoveryScheduled,
            });
            if (!details.recoveryScheduled) appServerExitedDuringTurn = true;
          },
          onProcessError: (details): void => {
            recordCodexProcessDiagnostic({
              kind: 'codex_process_error',
              error: details.error,
              stderrTail: details.stderrTail,
            });
          },
          onProcessRecovery: (details): void => {
            recordCodexProcessDiagnostic({
              kind: 'codex_process_recovery',
              recoveryStatus: details.status,
              ...(details.strategy
                ? { recoveryStrategy: details.strategy }
                : {}),
              ...(details.error ? { error: details.error } : {}),
            });
          },
        });
        constructingClient = nextClient;
        appliedCodexContextWindows.set(nextClient, {
          setting: contextWindowSetting,
          effectiveSetting: contextWindow.config
            ? (contextWindowSetting ?? 'model-default')
            : 'model-default',
          model: contextWindowModel,
          ...(contextWindow.resolved ? {} : { pending: contextWindowRoute }),
        });
        ingestionLagOwner.client = nextClient;
        registerIngestionLagOwner(nextClient, ingestionLagOwner);
        turnState.recordSessionEvent({
          type: 'phase',
          phase: 'codex.client_created',
        });
        let appliedApprovalMode = createdApprovalMode;
        while (appliedApprovalMode !== getApprovalMode()) {
          const latestApprovalMode = getApprovalMode();
          await nextClient.setApprovalMode(latestApprovalMode);
          appliedApprovalMode = latestApprovalMode;
        }
        if (isDestroyed()) {
          retireClientSessionOwners(nextClient);
          nextClient.dispose();
          throw new Error(SESSION_DESTROYED_ERROR_MESSAGE);
        }
        forceMaterializeOnResume = false;
        setClient(nextClient);
        ambient.attached();
        return nextClient;
      };

      while (!isDestroyed()) {
        let message: QueuedCodexMessage | undefined;

        if (messageQueue.length > 0) {
          message = messageQueue.shift();
        } else {
          message = await new Promise<QueuedCodexMessage | undefined>(
            (resolve) => {
              setWaiter(resolve);
            },
          );
        }

        if (message === undefined || isDestroyed()) {
          break;
        }

        currentMessage = message;
        currentExecutionUserMessageId = message.userMessageId;
        appServerExitedDuringTurn = false;
        const turnPlanMode = getPlanMode();
        setActiveTurn(message);
        const usageTurn = skillUsage.startTurn(
          message.skillUsageTurnId ?? randomUUID(),
          message.countsTowardSkillUsage === true,
        );
        let repairSetupFailed = false;

        try {
          message.staleProxyRouteRecoverySignal?.throwIfAborted();
          markCodexTurnStarting();
          turnState.markTurnActive(message.userMessageId);
          const activeClient = await ensureClient(message.userMessageId);
          turnState.recordSessionEvent({
            type: 'phase',
            phase: 'codex.turn_start',
          });
          const selectedModel = getModel() ?? opts.model;
          let turnModel = preparedInvocationState.runtimeModel ?? selectedModel;
          let turnGatewayRoute:
            | {
                gatewayModel: string;
                supportedThinkingLevels: readonly ThinkingLevel[];
              }
            | undefined;
          const routingModel = selectedModel ?? initialGatewaySelection;
          if (aiCreditsRoutingApplied && routingModel) {
            const cachedGatewayRoute = gatewayTurnModels.get(routingModel);
            const gatewayEntry = cachedGatewayRoute
              ? undefined
              : resolveGatewayModelEntry(routingModel);
            const resolvedGatewayRoute =
              cachedGatewayRoute ??
              (gatewayEntry
                ? {
                    gatewayModel: gatewayEntry.gatewayId,
                    supportedThinkingLevels: [
                      ...gatewayEntry.supportedThinkingLevels,
                    ],
                  }
                : undefined);
            if (resolvedGatewayRoute) {
              gatewayTurnModels.set(routingModel, resolvedGatewayRoute);
              turnGatewayRoute = resolvedGatewayRoute;
              turnModel = resolvedGatewayRoute.gatewayModel;
            }
          }
          if (aiCreditsRoutingApplied && turnGatewayRoute) {
            const pickedModel =
              preparedInvocationState.runtimeModel ?? selectedModel;
            const servedModel =
              resolveGatewayModelEntry(pickedModel)?.gatewayId ===
              turnGatewayRoute.gatewayModel
                ? undefined
                : resolveModelIdForGatewayId(turnGatewayRoute.gatewayModel);
            if (servedModel !== undefined && servedModel !== pickedModel) {
              getExecutionObservabilityIngest().setChatTurnServedModel(
                buildSessionKey(opts.projectId, opts.worktreeId, opts.chatId),
                servedModel,
              );
            }
          }
          const inventory = parseLeadingInvocationToken(message.text)
            ? await loadCachedInventory(this.providerType).catch(() => null)
            : null;
          const providerInventoryEntries =
            inventory?.entries.filter(
              (entry) => entry.provider === this.providerType,
            ) ?? [];
          const normalizationEntries =
            this.providerType === 'codex'
              ? [
                  ...providerInventoryEntries.filter(
                    (entry) => entry.kind !== 'skill',
                  ),
                  ...codexStandaloneInvocationEntries,
                ]
              : providerInventoryEntries;
          if (this.providerType === 'codex') {
            const matched = matchInvocationEntry(
              message.text,
              normalizationEntries,
            );
            const canonical =
              matched &&
              providerInventoryEntries.find(
                (entry) => entry.invocationKey === matched.invocationKey,
              );
            if (canonical) skillUsage.observeEntry(usageTurn, canonical);
          }
          const input = normalizeInvocationToken(
            message.text,
            normalizationEntries,
          );
          const ledgerHint = ledger.tools
            ? await ledger.tools.assignmentHint()
            : undefined;
          const turnInput = ledgerHint ? `${ledgerHint}\n\n${input}` : input;
          getTurnPreparationSignal().throwIfAborted();
          const turnModelConfig = getModelConfig();
          const routeEvidence: Parameters<typeof buildCodexSpeedRouteFacts>[0] =
            {
              selectedModel: selectedModel ?? null,
              runtimeModel: turnModel ?? null,
              harness: 'codex',
              providerType: this.providerType,
              gateway: aiCreditsRoutingApplied
                ? codexSpeedGatewayForOrigin(
                    resolveGatewayModelEntry(selectedModel)?.origin,
                  )
                : null,
              codexConfig: preparedInvocationState.threadConfig ?? null,
              environment: preparedInvocationState.extraEnv,
              mockProvider: Boolean(resolveCodexMockAppServerOverride()),
            };
          const liveLevel = getThinkingLevel();
          const thinkingLevel =
            message.thinkingLevel === 'persistent' || liveLevel === 'persistent'
              ? message.thinkingLevel
              : liveLevel;
          let persistentAdmission: CodexPersistentAdmission | undefined;
          if (thinkingLevel === 'persistent') {
            const routing = codexProviderHostPort().modelGatewayAndRouting;
            const selection = message.persistentSelection;
            if (!selection?.model || selection.model !== selectedModel) {
              throw new CodexPersistentUnavailableError();
            }
            persistentAdmission = {
              generation: selection.generation,
              route: buildCodexSpeedRouteFacts(routeEvidence),
            };
            await routing.readCodexSpeedCatalog();
            codexPersistentTurnGuard(persistentAdmission, turnModel)();
          }
          const speedAdmission = await admitCodexSpeed(
            turnModelConfig.speed,
            routeEvidence,
          );
          getTurnPreparationSignal().throwIfAborted();
          const callIdRepair =
            repairCallIdsForThreadId && !managedDelegation?.activeCount
              ? {
                  threadId: repairCallIdsForThreadId,
                  commitThreadId: (
                    sourceId: string,
                    replacementId: string,
                    canCommit: () => boolean,
                  ): Promise<boolean> =>
                    commitCodexRepairThreadId(
                      {
                        projectId: opts.projectId,
                        worktreeId: opts.worktreeId,
                        chatId: opts.chatId,
                      },
                      sourceId,
                      replacementId,
                      () => turnState.ownsKeyResources() && canCommit(),
                    ),
                  onSettled: (): void => {
                    repairCallIdsForThreadId = undefined;
                    attemptedCallIdRepair = true;
                  },
                  onSetupFailure: (): void => {
                    repairSetupFailed = true;
                  },
                }
              : undefined;
          const turnResult = await activeClient.startTurn({
            text:
              managedDelegation?.applyPolicyGuidance(turnInput) ?? turnInput,
            cwd: opts.cwd,
            submissionId: message.submissionId,
            clientUserMessageId: message.userMessageId ?? message.submissionId,
            executionUserMessageId: message.userMessageId,
            callIdRepair,
            model: turnModel,
            capabilityModel: selectedModel,
            aiCreditsRouted: aiCreditsRoutingApplied,
            ...(turnGatewayRoute
              ? {
                  supportedThinkingLevels:
                    turnGatewayRoute.supportedThinkingLevels,
                }
              : {}),
            thinkingLevel,
            persistentAdmission,
            planMode: turnPlanMode,
            modelConfig: turnModelConfig,
            ultrafastAdmitted: speedAdmission.speed === 'ultrafast',
            proposalMode: getProposalMode(),
          });
          currentExecutionUserMessageId =
            activeClient.getExecutionUserMessageId?.() ?? message.userMessageId;
          if (currentExecutionUserMessageId) {
            setLastExecutionUserMessageId(currentExecutionUserMessageId);
          }

          if (
            !attemptedCallIdRepair &&
            turnResult.status === 'failed' &&
            isOverlengthCallIdError(turnResult.error)
          ) {
            repairCallIdsForThreadId =
              activeClient.getThreadId() ?? initialThreadId;
          }
          if (activeClient.hasProviderOwnedTurn()) {
            resultEmitted = true;
            markCodexTurnFinished();
            clearActiveTurn();
            continue;
          }

          const terminalOutcome: CodexTurnTerminalEvidence['outcome'] =
            turnResult.status === 'failed'
              ? 'failed'
              : turnResult.status === 'interrupted'
                ? 'interrupted'
                : 'completed';
          recordCodexTurnEnd(key, {
            ...(currentExecutionUserMessageId !== undefined
              ? { turnUserMessageId: currentExecutionUserMessageId }
              : {}),
            outcome: terminalOutcome,
            endedAtMs: Date.now(),
          });
          const recoverySignal = getTurnPreparationSignal();
          resultEmitted = true;
          turnState.markTurnIdle();
          markCodexTurnFinished();
          if (turnResult.status === 'failed') {
            reportCodexSpeedTurnFailure(speedAdmission, turnModel, {
              codexErrorInfo: turnResult.codexErrorInfo,
              message: turnResult.error,
            });
            const failedThreadKey =
              activeClient.getThreadId() ?? initialThreadId;
            const staleProxyRouteFailure = isStaleProxyRouteError(
              turnResult.error,
            );
            const stopAutomaticRecovery =
              message.staleProxyRouteRetried === true || staleProxyRouteFailure;
            if (stopAutomaticRecovery) {
              const markForRecreation = (): void =>
                markSessionForNextTurnRecreation(
                  opts.projectId,
                  opts.worktreeId,
                  opts.chatId,
                );
              if (isDestroyed() || recoverySignal.aborted) {
                throw new Error(
                  isDestroyed()
                    ? SESSION_DESTROYED_ERROR_MESSAGE
                    : 'turn_cancelled',
                );
              }
              if (
                !message.staleProxyRouteRetried &&
                staleProxyRouteFailure &&
                failedThreadKey !== undefined &&
                !staleProxyRouteRetriedThreadIds.has(failedThreadKey) &&
                staleProxyRouteRetriedThreadIds.size <
                  MAX_STALE_PROXY_ROUTE_RECOVERIES
              ) {
                staleProxyRouteRetriedThreadIds.add(failedThreadKey);
                initialThreadId = failedThreadKey;
                forceMaterializeOnResume = true;
                message.staleProxyRouteRetried = true;
                try {
                  activeClient.dispose();
                } finally {
                  setClient(null);
                }
                if (isDestroyed() || recoverySignal.aborted) {
                  throw new Error(
                    isDestroyed()
                      ? SESSION_DESTROYED_ERROR_MESSAGE
                      : 'turn_cancelled',
                  );
                }
                messageQueue.unshift({
                  ...message,
                  staleProxyRouteRecoverySignal: recoverySignal,
                  revivesSettledTurn: true,
                });
                clearActiveTurn();
                turnState.noteSessionMessageQueued(messageQueue.length);
                continue;
              }
              markForRecreation();
            }
            if (
              !stopAutomaticRecovery &&
              failedThreadKey !== undefined &&
              isIncompatibleReasoningHistoryError(turnResult.error) &&
              !incompatibleReasoningRetriedThreadIds.has(failedThreadKey) &&
              incompatibleReasoningRetriedThreadIds.size <
                MAX_INCOMPATIBLE_REASONING_HISTORY_REBUILDS
            ) {
              incompatibleReasoningRetriedThreadIds.add(failedThreadKey);
              initialThreadId = activeClient.getThreadId() ?? initialThreadId;
              forceMaterializeOnResume = true;
              retireClientSessionOwners(activeClient);
              activeClient.dispose();
              setClient(null);
              messageQueue.unshift({ ...message, revivesSettledTurn: true });
              clearActiveTurn();
              turnState.noteSessionMessageQueued(messageQueue.length);
              continue;
            }
            if (
              !stopAutomaticRecovery &&
              opts.assistantMode === 'app-advisor' &&
              isUnknownDynamicToolError(turnResult.error) &&
              !hasRetriedUnknownDynamicTool
            ) {
              hasRetriedUnknownDynamicTool = true;
              getExecutionObservabilityIngest().recordSessionDiagnostic({
                version: 1,
                timestamp: new Date().toISOString(),
                kind: 'phase_slow',
                sessionKey: key,
                projectId: opts.projectId,
                worktreeId: opts.worktreeId,
                chatId: opts.chatId,
                providerType: 'codex',
                phase: 'app_advisor_dynamic_tool_recreate',
                elapsedMs: 0,
              });
              initialThreadId = activeClient.getThreadId() ?? initialThreadId;
              forceMaterializeOnResume = true;
              retireClientSessionOwners(activeClient);
              activeClient.dispose();
              setClient(null);
              messageQueue.unshift({ ...message, revivesSettledTurn: true });
              clearActiveTurn();
              turnState.noteSessionMessageQueued(messageQueue.length);
              continue;
            }
            let modelAccessFailure: CodexAccountModelAccessFailure | null =
              null;
            try {
              modelAccessFailure = await resolveCodexAccountModelAccessFailure({
                error: turnResult.error,
                codexErrorInfo: turnResult.codexErrorInfo,
                owner: await resolveSessionWorkOwner(opts),
                ...(turnModel ? { turnModel } : {}),
              });
            } catch (error) {
              // eslint-disable-next-line no-console
              console.warn(
                '[codex-session] model access failure lookup failed',
                error,
              );
            }
            await emitTerminal({
              type: 'result',
              is_error: true,
              result: turnResult.error ?? 'Codex turn failed',
              subtype: 'codex_error',
              ...(turnResult.codexErrorInfo
                ? { codexErrorInfo: turnResult.codexErrorInfo }
                : {}),
              errors: [turnResult.error ?? 'Codex turn failed'],
              ...(modelAccessFailure
                ? { [CANOPY_MODEL_ACCESS_FAILURE_FIELD]: modelAccessFailure }
                : {}),
            });
            clearActiveTurn();
            continue;
          }

          if (turnResult.proposedPlanText) {
            const planExitEvent: PlanExitRequestEvent = {
              requestId: randomUUID(),
              projectId: opts.projectId,
              worktreeId: opts.worktreeId,
              chatId: opts.chatId,
              source: 'codex',
              reviewMode: 'proposal',
              toolInput: {
                plan: turnResult.proposedPlanText,
                source: 'codex',
              },
            };
            await commitPendingPlanExit(planExitEvent);
            interfacePort.presentPlanExit(planExitEvent);
            getAttentionTracker().mark({
              projectId: opts.projectId,
              worktreeId: opts.worktreeId,
              chatId: opts.chatId,
              state: 'needs_input',
              reason: 'plan_review',
              sourceId: 'plan-review',
            });
          }

          await emitTerminal({
            type: 'result',
            is_error: false,
            result:
              turnResult.status === 'interrupted'
                ? 'Turn cancelled'
                : 'Turn completed',
          });
          clearActiveTurn();
        } catch (error: unknown) {
          if (message.staleProxyRouteRetried && turnState.ownsKeyResources()) {
            markSessionForNextTurnRecreation(
              opts.projectId,
              opts.worktreeId,
              opts.chatId,
            );
          }
          if (getClient()?.hasProviderOwnedTurn()) {
            const cancelled =
              error instanceof Error && error.message === 'turn_cancelled';
            if (
              repairSetupFailed &&
              currentExecutionUserMessageId &&
              !isDestroyed()
            ) {
              const detail =
                error instanceof Error ? error.message : String(error);
              await emitTerminal(
                cancelled
                  ? {
                      type: 'result',
                      is_error: false,
                      result: 'Turn cancelled',
                    }
                  : {
                      type: 'result',
                      is_error: true,
                      result: detail,
                      subtype: 'codex_error',
                      errors: [detail],
                      ...classifyCodexTransportError(error),
                    },
                true,
              );
            }
            resultEmitted = true;
            markCodexTurnFinished();
            clearActiveTurn();
            continue;
          }
          recordCodexTurnEnd(key, {
            ...(currentExecutionUserMessageId !== undefined
              ? {
                  turnUserMessageId: currentExecutionUserMessageId,
                }
              : {}),
            outcome: codexTurnOutcomeForError(error),
            endedAtMs: Date.now(),
          });
          turnState.markTurnIdle();
          markCodexTurnFinished();
          if (terminalAdmissionFailed) {
            throw error;
          }
          if (isDestroyed()) {
            finishCodexSessionTurn(key, currentExecutionUserMessageId);
            break;
          }

          if (
            error instanceof Error &&
            error.message === AI_CREDITS_BACKSTOP_ABORT_ERROR
          ) {
            resultEmitted = true;
            await emitTerminal({
              type: 'result',
              is_error: false,
              result: 'Session ended',
            });
            clearActiveTurn();
            break;
          }

          if (
            error instanceof Error &&
            (error.message === 'turn_cancelled' ||
              error.message === SESSION_DESTROYED_ERROR_MESSAGE)
          ) {
            resultEmitted = true;
            await emitTerminal({
              type: 'result',
              is_error: false,
              result: 'Turn cancelled',
            });
            clearActiveTurn();
            continue;
          }

          resultEmitted = true;
          await emitTerminal({
            type: 'result',
            is_error: true,
            result: error instanceof Error ? error.message : String(error),
            subtype: 'codex_error',
            errors: [error instanceof Error ? error.message : String(error)],
            ...(classifyCodexTransportError(error) ?? {}),
            ...turnEndStateStamp(
              codexTurnFailureState(error, appServerExitedDuringTurn),
            ),
          });
          clearActiveTurn();
        }
      }
    } catch (error: unknown) {
      if (getClient()?.hasProviderOwnedTurn()) {
        clearCodexTurnInProgress();
        clearActiveTurn();
        return;
      }
      resultEmitted = true;
      if (currentMessage) {
        recordCodexTurnEnd(key, {
          ...(currentExecutionUserMessageId !== undefined
            ? { turnUserMessageId: currentExecutionUserMessageId }
            : {}),
          outcome: codexTurnOutcomeForError(error),
          endedAtMs: Date.now(),
        });
      }
      turnState.markTurnIdle();
      clearCodexTurnInProgress();
      if (terminalAdmissionFailed) {
        throw error;
      }
      if (
        error instanceof Error &&
        (error.message === 'turn_cancelled' ||
          error.message === SESSION_DESTROYED_ERROR_MESSAGE)
      ) {
        await emitTerminal({
          type: 'result',
          is_error: false,
          result: 'Session aborted',
        });
        clearActiveTurn();
        return;
      }
      await emitTerminal({
        type: 'error',
        error: error instanceof Error ? error.message : String(error),
        ...turnEndStateStamp(
          codexTurnFailureState(error, appServerExitedDuringTurn),
        ),
      });
      clearActiveTurn();
    } finally {
      try {
        if (!resultEmitted) {
          if (currentMessage) {
            recordCodexTurnEnd(key, {
              ...(currentExecutionUserMessageId !== undefined
                ? { turnUserMessageId: currentExecutionUserMessageId }
                : {}),
              outcome: 'interrupted',
              endedAtMs: Date.now(),
            });
          }
          turnState.markTurnIdle();
          clearCodexTurnInProgress();
          await emitTerminal({
            type: 'result',
            is_error: false,
            result: 'Session ended',
          });
        }
      } finally {
        clearActiveTurn();
        ledger.tools?.dispose();
        try {
          managedDelegation?.detach();
        } finally {
          unregisterOwnSession();
        }
      }
    }
  }
}
