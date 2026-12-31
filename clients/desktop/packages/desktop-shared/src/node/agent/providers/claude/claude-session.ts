import { hasUserSuppliedClaudeCredentialInEnv } from '@canopy/core-runtime/node/agent/provider-auth';
import {
  AI_CREDITS_NO_BILLING_SOURCE_EVENT_FLAG,
  AI_CREDITS_SIGN_IN_RESOLVES_EVENT_FLAG,
  refusedBillingOwner,
} from '@canopy/protocol';
import { isWatchDelegatesCompatibilityName } from '@canopy/core-runtime/node/chat/delegation/watch-delegates-tombstone';
import { parseLeadingInvocationToken } from '@canopy/execution-engine/lib/invocation-prefix-normalizer';
import {
  bindInMemoryAttachments,
  secretFileReadRedirect,
  ambientSecretDenyRules,
  ambientSecretModeChanged,
  openClaudeAmbientSecretEnv,
  type ClaudeAmbientSecretEnv,
  type AgentInterfacePort,
  managedDelegationEnabled,
  type ManagedDelegationSession,
  logMainProcessError,
  recordChatEventDropped,
  buildClaudeProxyEnv,
  buildBrokeredOrgGatewayClaudeEnv,
  resolveSessionAiCreditsAttribution,
  emitAiCreditsRoutingStatus,
  emitAiCreditsUsageLimitReached,
  emitAiCreditsNoBillingSource,
  getAiCreditsRoutingContext,
  hasUserSuppliedProviderCredential,
  isAiCreditsChosenOverAccountProxy,
  resolveAiCreditsRoutingDecision,
  routingAttemptOf,
  resolveOrgGatewayCredential,
  captureSessionWorkOwner,
  resolveSessionWorkOwner,
  resolveAccountProxySessionRoute,
  watchAccountProxySwitches,
  checkModelGatewayRoute,
  getCurrentModelGatewayIndex,
  getMockLlmOrigin,
  isProviderNativelyAuthenticated,
  isProviderNativelyAuthenticatedBeforeRefusal,
  isProviderNativelyAuthenticatedForRouting,
  refreshProviderAuthAfterNativeFailure,
  peekProviderAccountIdentity,
  isCodeGraphAvailableForWorkspace,
  buildCodeGraphAvailabilityPrompt,
  admitClaudeSessionMods,
  createSkillUsageTracker,
  detectAiCreditsNoBillingSource,
  markProviderQuotaReached,
  startQuotaObservation,
  type SkillUsageTracker,
  claudeCodeGraphSteeringContext,
  createManagedDelegationSession,
  isClaudeCodeGraphBuildToolName,
  isClaudeCodeGraphPostToolUse,
  isClaudeCodeGraphToolName,
  loadConfiguredClaudeCodeGraphSourceExtensions,
  beginClaudeCodeGraphToolCall,
  steerClaudeCodeGraphToolUse,
  readClaudeCodeGraphToolAnswer,
  recordClaudeCodeGraphOrientation,
  recordUsageLimitedChat,
  buildUsageLimitedEntry,
  buildAccountProxyUsageLimitedEntry,
  classifyAccountChangeResume,
  resolveWorkspaceRecordingSnapshot,
  type ApprovalSessionHandle,
  resolvePlugins,
  resolveEffectiveChatPluginContext,
  loadCachedInventory,
  normalizeInvocationToken,
  getMcpHttpProxyService,
  rejectAllForSession,
  mayExposeLedgerTools,
  openLedgerChatTools,
  type LedgerChatSettings,
  type LedgerChatTarget,
  type LedgerChatToolsSession,
  readLatestPreferencesFile,
  readLocalMemoryEnabledPreference,
  buildPlanFileSystemInstruction,
  noteChatSessionEvent,
  getAttentionTracker,
  commitPendingPlanExit,
  getExecutionObservabilityIngest,
  captureClaudeContextSnapshot,
  claudeContextEndTokens,
  logMainProcessWarn,
  addSessionSlashCommands,
  spawnClaudeCodeProcessOffMain,
  withholdClaudeProcessStdoutCreditUntil,
  recordHostedClaudeProcessDiagnostic,
  createE2eClaudeQueryWithPrelude,
  ambientTurnClaudeToolRefusal,
  botModeToolRefusal,
  planExitRefusal,
} from './session-host';
import {
  artifactRepublishRuntimeFields,
  unattendedPluginOptions,
} from '@canopy/core-runtime/node/agent/session';
import {
  APPROVAL_CANCELLED_MESSAGE,
  APPROVAL_CHECK_FAILED_MESSAGE,
  POLICY_DENIED_FALLBACK_MESSAGE,
} from '@canopy/protocol/approvals';
import {
  detectClaudeHostedNoBillingSource,
  hasClaudeProxyFailureEvidence,
} from '@canopy/desktop-shared/remote-control/provider-usage-limit';
import {
  CHILD_TOOL_LIVENESS_STAMP,
  isAiCreditsFailureEventShape,
  readChildToolLivenessStamp,
  type ChildToolLiveness,
  readClaudeApiErrorStatus,
} from '@canopy/agent-transcript';
import { CANOPY_SESSION_RESTART_EVENT_TYPE } from '@canopy/agent-transcript/types';
import { readClaudeSessionModelFallback } from '@canopy/agent-transcript/lib/claude-model-fallback';
import { withProxyFailureRestored } from '@canopy/desktop-shared/node/agent/ai-credits-proxy-failure-restore';
import { chatInputRefusal } from '@canopy/protocol/remote-control/shell/input-delivery';
import {
  classifyClaudeConnectorAvailability,
  type ClaudeConnectorManagedRoute,
} from '@canopy/desktop-shared/node/agent/claude-connector-availability';
import {
  CLAUDE_CONNECTOR_AVAILABILITY_EVENT,
  type ClaudeConnectorAvailability,
} from '@canopy/protocol/remote-control/shell';
import { withClaudeAiCreditsFallbackError } from '@canopy/desktop-shared/node/agent/providers/claude/claude-ai-credits-fallback-error';
import { claudeManagedSettingsGuard } from '@canopy/desktop-shared/node/claude/claude-managed-settings';
import { normalizeClaudeMaxTurns } from '@canopy/desktop-shared/constants/preferences';
import type { UUID } from 'node:crypto';
import {
  query as claudeQuery,
  type CanUseTool,
  type HookInput,
  type HookJSONOutput,
  type PermissionResult,
  type Query,
  type Options as QueryOptions,
  type McpServerConfig,
  type SpawnOptions,
  type SpawnedProcess,
} from '@anthropic-ai/claude-agent-sdk';
import { BRAND } from '@canopy/brand/current';
import {
  APP_ADVISOR_TOOL_REGISTRY,
  getAppAdvisorLedgerToolNames,
} from '@canopy/desktop-shared/lib/app-advisor-tools';
import { isClaudeChainUuid } from '@canopy/desktop-shared/lib/claude-fork-resume-point';
import { brandEnvName } from '@canopy/execution-engine/brand/env';
import { randomBytes, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { observeRoutedTurnBinding } from '@canopy/desktop-shared/node/agent/session/session-event-router';
import {
  ClaudeInputDelivery,
  withDeliveryDeadline,
} from '@canopy/desktop-shared/node/agent/providers/claude/claude-input-delivery';
import { ClaudeSteerContinuation } from '@canopy/desktop-shared/node/agent/providers/claude/claude-steer-continuation';
import { ChatPluginsUncheckedError } from '@canopy/desktop-shared/node/claude/chat-plugins-unchecked-error';
import {
  createFirstPromptSignal,
  PRE_SPAWN_SESSION_CLOSED,
  resolveRoutingForQueuedPrompt,
  type FirstPromptSignal,
} from '@canopy/desktop-shared/node/agent/providers/claude/claude-pre-spawn-refusal';
import {
  ClaudeEventTaskTracker,
  ClaudeTurnBindingTracker,
  getClaudeTurnLifecycleProducer,
  isClaudeTaskEventResult,
  readClaudePeerWakeCause,
  readClaudeStartedCommandUuid,
  readClaudeWakeCause,
  releaseClaudeTurnLifecycleProducer,
} from '@canopy/desktop-shared/node/agent/providers/claude/claude-turn-lifecycle';
import type { SpawnedBy, TurnBinding } from '@canopy/protocol/canopy-core';
import type {
  AgentProvider,
  AgentSession,
  AgentSessionOptions,
  AgentSessionSendOptions,
} from '@canopy/core-runtime/node/agent/session';
import { resolveGatewayModelEntry } from '@canopy/execution-engine/lib/gateway-model-availability';
import {
  scopeDerivedNotices,
  withFailureSourceScope,
} from '@canopy/desktop-shared/node/agent/failure-source-scope';
import { getCodexGatewayProxyService } from '@canopy/core-runtime/node/agent/providers/codex';
import {
  buildClaudeGatewayTurnFailure,
  ClaudeGatewayTurnTracker,
  type ClaudeGatewayRouteIdentity,
} from './claude-gateway-turn-failure';
import type { GatewayTurnFailedEventData } from '@canopy/desktop-shared/types';
import {
  isOrgGatewayRoute,
  isUnavailableModelSelection,
} from '@canopy/execution-engine/lib/gateway-model-availability';
import { isCoworkWorkspace } from '@canopy/core-runtime/node/workspace/workspace-registry';
import {
  detectClaudeQuotaReached,
  readClaudeQuotaResetsAt,
} from '@canopy/desktop-shared/remote-control/provider-usage-limit';
import { classifyAgentFailure } from '@canopy/execution-engine/agent-failures';
import { createClaudeContractGuard } from '@canopy/desktop-shared/node/agent/session/provider-contract-guard';
import { buildProviderAuthFailureEvent } from '@canopy/desktop-shared/node/agent/provider-auth-failure-event';
import { recordEventReceiptTime } from '@canopy/desktop-shared/node/agent/event-receipt-time';
import type {
  CanopyAuthFailureEventData,
  ChatContextUsageBreakdown,
} from '@canopy/desktop-shared/types';
import {
  buildClaudeThinkingFlagSettings,
  buildClaudeThinkingOptions,
  clampThinkingLevelForModel,
  buildAiCreditsRequiredError,
  buildNoBillingSourceError,
  buildSignedOutNoBillingSourceError,
  DEFAULT_CLAUDE_MODEL,
  NO_BILLING_SOURCE_ERROR_CODE,
  hasAnySelections,
  resolveModelAlias,
  type ApprovalMode,
  type TrackedPlanData,
  type ChatModel,
  OLLAMA_SERVER_UNAVAILABLE_ERROR_CODE,
  type ThinkingLevel,
  type PlanExitRequestEvent,
} from '@canopy/desktop-shared/types';
import { ClaudeSessionMcpServers } from '@canopy/desktop-shared/node/claude/claude-session-mcp-servers';
import {
  approvalCheckForClaudeTool,
  claudePermissionModeFor,
  CLAUDE_PLAN_MODE_BOOKKEEPING_CONTEXT,
  isClaudePlanModeBookkeepingTool,
} from '@canopy/desktop-shared/node/claude/claude-approval-adapter';
import { reportedToolFolder } from '@canopy/desktop-shared/node/approvals/tool-checks';
import {
  resolveClaudeModAdmissionContext,
  resolveClaudeModAdmissionLaunch,
} from '@canopy/desktop-shared/node/claude/claude-mod-admission-launch';
import {
  clearClaudeModAdmissionSessionRecords,
  buildClaudeModsSkippedEvent,
  replaceClaudeModAdmissionSessionRecords,
} from '@canopy/desktop-shared/node/lib/claude-mod-admission-session';
import {
  CLAUDE_MOD_HOT_RELOAD_ACCEPT,
  claudeModHotReloadQuestions,
  currentClaudeModConsentEpoch,
  isClaudeModHotReloadQuestion,
  withClaudeModHotReloadAnswers,
} from '@canopy/desktop-shared/node/agent/claude-mod-hot-reload-question';
import {
  ClaudeModSurfaceBridge,
  runClaudeModSurfaceCommand,
} from '@canopy/desktop-shared/node/agent/providers/claude/claude-mod-surface-bridge';
import { isClaudeModSurfaceMessage } from '@canopy/protocol/extension-ui';
import { CANOPY_INJECTED_TOOL_REGISTRY } from '@canopy/execution-engine/lib/canopy-injected-tools';
import {
  ASK_USER_HTTP_TIMEOUT_MS,
  CANOPY_MCP_TOOL_TIMEOUT_MS,
} from '@canopy/execution-engine/lib/canopy-injected-tool-surfaces';
import { claudeNativeMemoryOptions } from '@canopy/execution-engine/node/lib/native-memory';
import { mergeClaudeModAdmissionSettings } from '@canopy/execution-engine/node/plugins/claude-mod-admission';
import {
  markSessionTeardownCause,
  buildSessionKey,
  getChildToolLiveness,
  isSessionAccountProxyRouted,
  SessionUnavailableForTaskStopError,
  type SessionKeyOwnership,
  type StopBackgroundTaskOutcome,
} from '@canopy/core-runtime/node/agent/session';
import {
  registerSession,
  unregisterSession,
  getSessionKeyOwnership,
  getSessionInstanceId,
  recordClaudeSessionCronHookInput,
  createSessionPhaseTimer,
  recordSessionAccountProxyRoute,
  recordSessionNativeLogin,
  resetSessionLiveBackgroundTasks,
} from '@canopy/desktop-shared/node/agent/session/session-manager';
import { notifySteeringEligibilityChanged } from '@canopy/core-runtime/node/agent/session';
import { type OwnedTurnState } from '@canopy/core-runtime/node/agent/session';
import { createOwnedTurnState } from '@canopy/desktop-shared/node/agent/session/owned-turn-state';
import {
  getBundledClaudeBinaryPath,
  getBundledRtkBinaryPath,
  getBundledRgBinaryPath,
  getEnhancedEnv,
  getRtkManagedEnv,
} from '@canopy/execution-engine/pipelines/config-paths';
import { upsertPlanModeTrackedPlan } from './plan-mode-tracked-plan';
import {
  readPromptSuggestionsEnabled,
  sendPromptSuggestion,
} from '@canopy/core-runtime/node/agent/session';
import { isRecord } from '@canopy/core-runtime/node/type-guards';

import {
  buildRtkClaudeHooks,
  type RtkClaudeHookRewrite,
} from '@canopy/execution-engine/node/rtk/claude-hooks';
import { resolveAnthropicMockEnvOverride } from '@canopy/execution-engine/node/e2e-mock-env';
import { CLAUDE_SESSION_TITLE_OPT_OUT_ENV } from '@canopy/execution-engine/node/claude-session-title';
import {
  CLAUDE_RECEIPT_READ_AHEAD_BYTES,
  CLAUDE_STDOUT_IN_FLIGHT_LIMIT_BYTES,
} from '@canopy/desktop-shared/node/agent/claude-process-host-protocol';
import {
  getChatTurnAuditStatus,
  isPlanHandoffResult,
} from '@canopy/desktop-shared/node/lib/chat-turn-audit';
import { attachAnsweredMessageId } from '@canopy/desktop-shared/node/lib/provider-run-reconciliation';
import {
  claudeQueryFailureState,
  turnEndStateStamp,
} from '@canopy/desktop-shared/node/agent/turn-end-state';
import { assertAgentWorkerContext } from '@canopy/desktop-shared/node/lib/agent-worker-context';
import { isChatEventBacklogCapped } from '@canopy/core-runtime/node/heap-guard/chat-event-backlog';

export { runClaudeModSurfaceCommand };

const SUBAGENT_SECRET_REQUEST_DENIAL =
  'RequestSecrets, RunWithSecrets and WriteSecretsFile are not available to subagents. Use them from the main conversation instead.';

const CLAUDE_SECRET_TOOL_NAMES: ReadonlySet<string> = new Set([
  CANOPY_INJECTED_TOOL_REGISTRY.request_secrets.claudeToolName,
  CANOPY_INJECTED_TOOL_REGISTRY.run_with_secrets.claudeToolName.replace(
    CANOPY_INJECTED_TOOL_REGISTRY.run_with_secrets.displayName,
    CANOPY_INJECTED_TOOL_REGISTRY.request_secrets.displayName,
  ),
  CANOPY_INJECTED_TOOL_REGISTRY.run_with_secrets.claudeToolName,
  CANOPY_INJECTED_TOOL_REGISTRY.write_secrets_file.claudeToolName,
]);

const queryRefs = new Map<string, Query>();
const sessionOwners = new Map<string, symbol>();
const CLAUDE_RECEIPT_QUEUE_LIMIT = 256;
export const CLAUDE_STOP_TIMEOUT_MS = 10_000;
const CLAUDE_PICKED_MESSAGE_LIMIT = 256;

export type HostedClaudeSdkAttempt = (options: QueryOptions) => QueryOptions;
let hostedClaudeSdkAttempt: HostedClaudeSdkAttempt | undefined;

function watchHostedPlanExit(
  options: QueryOptions,
  handOff: () => void,
): QueryOptions {
  const { canUseTool } = options;
  if (!canUseTool) return options;
  const watched: CanUseTool = async (toolName, input, toolOptions) => {
    const result = await canUseTool(toolName, input, toolOptions);
    if (
      toolName === 'ExitPlanMode' &&
      result?.behavior === 'deny' &&
      result.interrupt === true
    )
      handOff();
    return result;
  };
  return { ...options, canUseTool: watched };
}

export function installHostedClaudeSdkAttempt(
  hook: HostedClaudeSdkAttempt,
): void {
  if (hostedClaudeSdkAttempt)
    throw new Error('A hosted Claude SDK attempt hook is already installed.');
  hostedClaudeSdkAttempt = hook;
}

const CLAUDE_CLI_EXIT_GRACE_MS = 5_000;

function reapClaudeCliAfterLoopExit(cli: SpawnedProcess, key: string): void {
  if (cli.exitCode !== null || (cli.signalCode ?? null) !== null) return;
  try {
    if (!cli.stdin.writableEnded) cli.stdin.end();
  } catch {}
  const timer = setTimeout(() => {
    logMainProcessWarn(
      `[claude-session] Claude CLI for ${key} outlived its query loop; killing it`,
    );
    cli.kill('SIGKILL');
  }, CLAUDE_CLI_EXIT_GRACE_MS);
  timer.unref?.();
  cli.once('exit', () => clearTimeout(timer));
}

interface OwnedSessionKey extends OwnedTurnState {
  release(): void;
}
const trackedPlansBySession = new Map<
  string,
  { planId: string; revisionNumber: number }
>();

export interface ClaudeStopFence {
  readonly processOwner: symbol;
  readonly turnId: string | undefined;
  readonly userMessageId: string | undefined;
  readonly turnEpoch: number;
}

export type ClaudeStopOutcome =
  | {
      readonly outcome: 'interrupted' | 'fallback-aborted';
      readonly fence: ClaudeStopFence;
    }
  | { readonly outcome: 'not-native-claude'; readonly fence?: never };

interface ClaudeStopController {
  capture(): ClaudeStopFence;
  isCurrent(fence: ClaudeStopFence): boolean;
  interrupt(fence: ClaudeStopFence): Promise<ClaudeStopOutcome>;
}

const nativeClaudeStopControllers = new WeakMap<
  AgentSession,
  ClaudeStopController
>();

export function captureClaudeStopFence(
  session: AgentSession | undefined,
): ClaudeStopFence | undefined {
  if (!session) return undefined;
  return nativeClaudeStopControllers.get(session)?.capture();
}

export function isClaudeStopFenceCurrent(
  session: AgentSession | undefined,
  fence: ClaudeStopFence,
): boolean {
  if (!session) return false;
  return nativeClaudeStopControllers.get(session)?.isCurrent(fence) ?? false;
}

export function interruptClaudeSessionForStop(
  session: AgentSession | undefined,
  fence?: ClaudeStopFence,
): Promise<ClaudeStopOutcome> {
  if (!session || !nativeClaudeStopControllers.has(session))
    return Promise.resolve({ outcome: 'not-native-claude' });
  const controller = nativeClaudeStopControllers.get(session);
  if (!controller) return Promise.resolve({ outcome: 'not-native-claude' });
  const capturedFence = fence ?? controller.capture();
  return controller.interrupt(capturedFence);
}

export function claudeModelToReapplyAfterFallback(live: {
  fallbackModel: string | undefined;
  selectedModel: ChatModel | undefined;
  reappliedFallbackModel?: string;
}): ChatModel | undefined {
  const { fallbackModel, selectedModel, reappliedFallbackModel } = live;
  if (!fallbackModel || !selectedModel) return undefined;
  const fallback = resolveModelAlias(fallbackModel);
  if (
    reappliedFallbackModel !== undefined &&
    fallback === resolveModelAlias(reappliedFallbackModel)
  )
    return undefined;
  return fallback === resolveModelAlias(selectedModel)
    ? undefined
    : selectedModel;
}

export interface ClaudeCompatibleInvocation {
  providerType: 'claude' | 'ollama';
  sdkModel?: string;
  envOverride?: Record<string, string>;
}

export interface ClaudeCodeProviderOptions {
  providerType?: 'claude' | 'ollama';
  prepareInvocation?: (
    model: ChatModel | undefined,
    reason: 'session-start' | 'model-change',
  ) => Promise<ClaudeCompatibleInvocation>;
}

interface QueuedClaudeMessage {
  text: string;
  userMessageId?: string;
  lifecycleExecutionId?: string;
  submissionId?: UUID;
  localSendEpoch?: number;
  steering?: boolean;
  canHandoff?: () => boolean;
  countsTowardSkillUsage?: boolean;
}

interface PickedClaudeMessage {
  message: QueuedClaudeMessage;
  deliveryUuid: string | undefined;
  startSkillUsage: (turnId: string) => void;
}

interface RunningClaudeTurn {
  id: string;
  origin: 'user' | 'autonomous';
  userMessageId?: string;
  lifecycleExecutionId?: string;
  pickedMessage?: QueuedClaudeMessage;
}

type ClaudeCreditsTurnOwner = RunningClaudeTurn | QueuedClaudeMessage;

interface ClaudeEventReceipt {
  readonly receivedAtMonotonicMs: number;
  readonly eventTurn: QueuedClaudeMessage | undefined;
  readonly runningTurn: RunningClaudeTurn | undefined;
  readonly creditsOwner: ClaudeCreditsTurnOwner | undefined;
  readonly hasForegroundTurn: boolean;
  readonly gatewayTurnFailure: GatewayTurnFailedEventData | undefined;
  readonly answeredMessageId: string | undefined;
  wakeTurnId?: string;
}

interface ClaudeStopTerminalWaiter {
  readonly fence: ClaudeStopFence;
  resolve: () => void;
  superseded: boolean;
  terminalReceived: boolean;
}

function isClaudeRootInitEvent(
  value: unknown,
): value is Record<string, unknown> {
  return (
    isRecord(value) &&
    value.type === 'system' &&
    value.subtype === 'init' &&
    value.parent_tool_use_id == null
  );
}

function isClaudeRootTerminalEvent(
  value: unknown,
): value is Record<string, unknown> {
  return (
    isRecord(value) &&
    value.type === 'result' &&
    value.parent_tool_use_id == null &&
    value.canopy_session_continues !== true &&
    !isClaudeTaskNotificationPreludeResult(value)
  );
}

function isClaudeContinuedResult(
  value: unknown,
): value is Record<string, unknown> {
  return (
    isRecord(value) &&
    value.type === 'result' &&
    value.parent_tool_use_id == null &&
    value.canopy_session_continues === true
  );
}

function isClaudeRootErrorEvent(
  value: unknown,
): value is Record<string, unknown> {
  return (
    isRecord(value) &&
    value.type === 'error' &&
    value.parent_tool_use_id == null
  );
}

function claudeEndedToolCalls({
  type,
  message,
}: Record<string, unknown>): string[] {
  if (type !== 'user' || !isRecord(message) || !Array.isArray(message.content))
    return [];
  return message.content.flatMap((block: unknown) =>
    isRecord(block) &&
    block.type === 'tool_result' &&
    typeof block.tool_use_id === 'string'
      ? [block.tool_use_id]
      : [],
  );
}

function readClaudeLifecycleSessionState(
  value: Record<string, unknown>,
): 'running' | 'requires_action' | 'idle' | undefined {
  if (value.type !== 'system' || value.subtype !== 'session_state_changed')
    return undefined;
  const rawState = value.state;
  if (rawState === 'running' || rawState === 'busy' || rawState === 'working')
    return 'running';
  if (rawState === 'requires_action') return 'requires_action';
  if (rawState === 'idle') return 'idle';
  return undefined;
}

function readClaudeLifecycleOriginKind(
  value: Record<string, unknown>,
): string | undefined {
  if (!isRecord(value.origin) || typeof value.origin.kind !== 'string')
    return undefined;
  return value.origin.kind;
}

function readClaudeLifecycleResultIndex(
  value: Record<string, unknown>,
): number | undefined {
  return typeof value.result_index === 'number' &&
    Number.isInteger(value.result_index) &&
    value.result_index >= 0
    ? value.result_index
    : undefined;
}

function isClaudeTaskNotificationPreludeResult(
  event: Record<string, unknown>,
): boolean {
  if (
    event.type !== 'result' ||
    event.is_error === true ||
    event.num_turns !== 0 ||
    event.result !== ''
  ) {
    return false;
  }
  const origin = event.origin;
  if (typeof origin !== 'object' || origin === null) {
    return false;
  }
  const kind = 'kind' in origin ? origin.kind : undefined;
  return kind === 'task-notification' || kind === 'task_notification';
}

const CLAUDE_FORK_RESUME_POINT_REJECTION_MARKERS = [
  'No message found with message.uuid of:',
  'Resume rejected by --resume-drops-turn:',
] as const;

function containsClaudeForkResumePointRejection(text: string): boolean {
  return CLAUDE_FORK_RESUME_POINT_REJECTION_MARKERS.some((marker) =>
    text.includes(marker),
  );
}

function isClaudeForkResumePointRejection(value: unknown): boolean {
  return isClaudeResumeRefusal(value, containsClaudeForkResumePointRejection);
}

function isClaudeLostSessionRejection(value: unknown): boolean {
  return isClaudeResumeRefusal(value, (text) =>
    text.includes('No conversation found with session ID:'),
  );
}

function isClaudeResumeRefusal(
  value: unknown,
  matches: (text: string) => boolean,
): boolean {
  if (value instanceof Error) return matches(value.message);
  if (typeof value === 'string') return matches(value);
  if (!isRecord(value) || value.type !== 'result' || value.is_error !== true) {
    return false;
  }
  const errors: unknown[] = Array.isArray(value.errors) ? value.errors : [];
  const candidates: unknown[] = [...errors, value.result];
  return candidates.some(
    (entry) => typeof entry === 'string' && matches(entry),
  );
}

const AI_CREDITS_BACKSTOP_ABORT = 'backstop-abort';
const PLUGINS_REFUSED = 'plugins-refused';

function getProviderErrorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) {
    return undefined;
  }
  return typeof error.code === 'string' ? error.code : undefined;
}

function isClaudeAccountChangeFailureEvent(event: unknown): boolean {
  if (typeof event !== 'object' || event === null) return false;
  if (!('type' in event)) return false;
  return (
    (event.type === 'assistant' &&
      'error' in event &&
      typeof event.error === 'string') ||
    (event.type === 'result' && 'is_error' in event && event.is_error === true)
  );
}

async function resolveClaudeAiCreditsRouting(
  opts: AgentSessionOptions,
  emit: (data: unknown) => void | Promise<void>,
  routeSessionId: string,
): Promise<
  | {
      env: Record<string, string>;
      model: string;
      organizationId?: string;
      credentialVersion?: string;
      nativeAuthFallback?: boolean;
      gatewayRoute?: ClaudeGatewayRouteIdentity;
    }
  | typeof AI_CREDITS_BACKSTOP_ABORT
  | null
> {
  if (opts.providerType === 'ollama') {
    return null;
  }
  const decision = await resolveAiCreditsRoutingDecision(
    opts.aiCreditsRouting,
    'claude',
    () =>
      isProviderNativelyAuthenticatedForRouting('claude', 'ai-credits-routing'),
    opts.subscriptionBillingOverride,
    opts.projectId,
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
    hasUserSuppliedProviderCredential('claude', opts.projectId)
  ) {
    return null;
  }
  const selectedModel =
    attempt?.modelId ??
    opts.model ??
    (attempt?.reason === 'no-native-auth' ? DEFAULT_CLAUDE_MODEL : undefined);
  if (isUnavailableModelSelection(selectedModel, 'claude')) {
    await emit({
      type: 'error',
      error:
        'This model is no longer available. Pick another model to continue.',
    });
    return AI_CREDITS_BACKSTOP_ABORT;
  }
  const entry = resolveGatewayModelEntry(selectedModel);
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
      error: buildSignedOutNoBillingSourceError('Claude'),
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
        : await isProviderNativelyAuthenticated('claude', 'ai-credits-routing');
    if (!nativelyAuthenticated) {
      await emit({
        type: 'error',
        error:
          "This model can't be used with AI Credits and Claude isn't connected. Connect Claude or pick a model covered by AI Credits.",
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
      const index = getCurrentModelGatewayIndex();
      const gateway = entry.organizationId
        ? index.byOrganization.get(entry.organizationId)
        : undefined;
      const configuredName =
        gateway && gateway.baseUrl === entry.baseUrl
          ? (gateway.displayName ?? gateway.organizationName)
          : undefined;
      return {
        env: await buildBrokeredOrgGatewayClaudeEnv(
          entry,
          routeSessionId,
          getMockLlmOrigin() ?? credential.baseUrl,
          attribution,
          true,
        ),
        model: entry.gatewayId,
        organizationId: entry.organizationId,
        credentialVersion: credential.credentialVersion,
        ...(entry.organizationId
          ? {
              gatewayRoute: {
                gatewayOrganizationId: entry.organizationId,
                gatewayName: configuredName?.trim() || 'AI gateway',
              },
            }
          : {}),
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
      await emitAiCreditsNoBillingSource(emit, 'claude');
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
        !hasUserSuppliedProviderCredential('claude', opts.projectId) &&
        !(await isProviderNativelyAuthenticatedBeforeRefusal(
          'claude',
          'ai-credits-routing',
        )));
    if (refuse) {
      const balanceEmpty = context !== null && context.creditsEligibilityKnown;
      if (balanceEmpty) await emitAiCreditsNoBillingSource(emit, 'claude');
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
        error: buildNoBillingSourceError('Claude'),
      });
      return AI_CREDITS_BACKSTOP_ABORT;
    }
    return null;
  }
  return {
    env: buildClaudeProxyEnv(
      entry,
      context.cskToken,
      context.cloudBaseUrl,
      attribution,
      { guestPrincipal: context.guestPrincipal },
    ),
    model: entry.gatewayId,
    nativeAuthFallback: attempt?.reason === 'no-native-auth' && !gatewayOnly,
  };
}

function withTurnMetadata(
  data: unknown,
  turn: QueuedClaudeMessage | undefined,
): unknown {
  if (!turn?.userMessageId || typeof data !== 'object' || data === null) {
    return data;
  }
  if (Array.isArray(data)) {
    return data;
  }
  return {
    ...data,
    canopy_turn_user_message_id: turn.userMessageId,
  };
}

function withChildToolLivenessStamp(
  data: unknown,
  opts: Pick<AgentSessionOptions, 'projectId' | 'worktreeId' | 'chatId'>,
  terminalLiveness?: ChildToolLiveness,
): unknown {
  if (!isRecord(data) || (data.type !== 'result' && data.type !== 'error')) {
    return data;
  }
  if (readChildToolLivenessStamp(data) !== undefined) return data;
  if (data.type === 'result' && data.canopy_session_continues === true)
    return data;
  return {
    ...data,
    [CHILD_TOOL_LIVENESS_STAMP]:
      terminalLiveness ??
      getChildToolLiveness(opts.projectId, opts.worktreeId, opts.chatId),
  };
}

export async function stopTaskForClaudeSession(
  projectId: string,
  worktreeId: string,
  chatId: string,
  taskId: string,
): Promise<StopBackgroundTaskOutcome> {
  const key = buildSessionKey(projectId, worktreeId, chatId);
  const queryRef = queryRefs.get(key);
  if (!queryRef) {
    throw new SessionUnavailableForTaskStopError();
  }

  try {
    await queryRef.stopTask(taskId);
    return 'stopped';
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    const status = /status:\s*([a-z_]+)/i.exec(message)?.[1]?.toLowerCase();
    if (
      status === 'killed' ||
      status === 'stopped' ||
      status === 'cancelled' ||
      status === 'canceled' ||
      status === 'failed' ||
      status === 'completed' ||
      /no active session|not running|unknown task|no such task/i.test(message)
    ) {
      return 'already-finished';
    }
    throw error;
  }
}

export type ClaudeNativeSubagentStopOutcome =
  | 'stopped'
  | 'unsupported'
  | 'not_running'
  | 'failed';

export async function stopNativeSubagentForClaudeSession(
  projectId: string,
  worktreeId: string,
  chatId: string,
  toolUseId: string,
  taskId: string,
  wasBackgrounded: boolean,
): Promise<ClaudeNativeSubagentStopOutcome> {
  const queryRef = queryRefs.get(
    buildSessionKey(projectId, worktreeId, chatId),
  );
  if (!queryRef) return 'not_running';

  try {
    const backgroundedNow = await queryRef.backgroundTasks(toolUseId);
    if (!backgroundedNow && !wasBackgrounded) return 'unsupported';
    await queryRef.stopTask(taskId);
    return 'stopped';
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    if (/is not running|unknown task|no such task/i.test(message)) {
      return 'not_running';
    }
    return 'failed';
  }
}

export async function getContextUsageForClaudeSession(
  projectId: string,
  worktreeId: string,
  chatId: string,
): Promise<ChatContextUsageBreakdown | null> {
  const queryRef = queryRefs.get(
    buildSessionKey(projectId, worktreeId, chatId),
  );
  if (!queryRef) return null;
  const usage = await queryRef.getContextUsage({ detail: 'summary' });
  return {
    categories: usage.categories.map((category) => ({
      name: category.name,
      tokens: category.tokens,
      kind: category.kind,
    })),
    totalTokens: usage.totalTokens,
    maxTokens: usage.rawMaxTokens,
    percentage: usage.percentage,
  };
}

function isEarlyClaudeToolUseCopy(
  data: Record<string, unknown>,
  earlyToolUseIds: ReadonlySet<string>,
): boolean {
  if (earlyToolUseIds.size === 0 || data.type !== 'assistant') return false;
  const content = isRecord(data.message) ? data.message.content : undefined;
  return (
    Array.isArray(content) &&
    content.length > 0 &&
    content.every(
      (part) =>
        isRecord(part) &&
        part.type === 'tool_use' &&
        typeof part.id === 'string' &&
        earlyToolUseIds.has(part.id),
    )
  );
}

export class ClaudeCodeProvider implements AgentProvider {
  private readonly providerType: 'claude' | 'ollama';
  private readonly prepareInvocationImpl: (
    model: ChatModel | undefined,
    reason: 'session-start' | 'model-change',
  ) => Promise<ClaudeCompatibleInvocation>;

  constructor(options?: ClaudeCodeProviderOptions) {
    this.providerType = options?.providerType ?? 'claude';
    this.prepareInvocationImpl =
      options?.prepareInvocation ??
      ((model: ChatModel | undefined): Promise<ClaudeCompatibleInvocation> => {
        const envOverride =
          this.providerType === 'claude'
            ? resolveAnthropicMockEnvOverride()
            : undefined;
        return Promise.resolve({
          providerType: this.providerType,
          ...(model ? { sdkModel: model } : {}),
          ...(envOverride ? { envOverride } : {}),
        });
      });
  }

  createSession(
    opts: AgentSessionOptions,
    onEvent: (data: unknown) => void | Promise<void>,
    interfacePort: AgentInterfacePort,
  ): AgentSession {
    assertAgentWorkerContext('ClaudeCodeProvider.createSession');
    const prepareInvocation = this.prepareInvocationImpl;
    const key = buildSessionKey(opts.projectId, opts.worktreeId, opts.chatId);
    const sessionOwner = Symbol();
    sessionOwners.set(key, sessionOwner);
    const ownsSession = (): boolean => sessionOwners.get(key) === sessionOwner;
    captureSessionWorkOwner(opts);
    const codeGraphToolsAdvertised =
      opts.codeGraphToolsAdvertised ??
      ((opts.assistantMode ?? 'default') === 'default' &&
        !isCoworkWorkspace(opts.projectId) &&
        isCodeGraphAvailableForWorkspace(opts.projectId));
    const sessionOpts: AgentSessionOptions = {
      ...opts,
      codeGraphToolsAdvertised,
      sessionApprovalRules: opts.sessionApprovalRules ?? [],
    };
    const abortController = new AbortController();
    const firstPrompt = createFirstPromptSignal(abortController.signal);
    const nativeClaudeSession = this.providerType === 'claude';
    const lifecycleScope = {
      projectId: opts.projectId,
      worktreeId: opts.worktreeId,
      chatId: opts.chatId,
    };
    const lifecycleTracker = nativeClaudeSession
      ? new ClaudeTurnBindingTracker()
      : undefined;
    const eventTasks = nativeClaudeSession
      ? new ClaudeEventTaskTracker()
      : undefined;
    const lifecycleProducer = nativeClaudeSession
      ? getClaudeTurnLifecycleProducer(lifecycleScope)
      : undefined;
    const queueOrderLifecycleProducer = nativeClaudeSession
      ? undefined
      : getClaudeTurnLifecycleProducer(lifecycleScope);
    const deliveredMessageIds = new Map<string, string>();
    let lifecycleTurnStartedAtMs: number | undefined;
    let pendingWakeCause: SpawnedBy | undefined;
    let nativeSessionStateObserved = false;
    let lastResultFallbackStateTurnId: string | undefined;
    const contractGuard = createClaudeContractGuard(
      {
        sessionKey: key,
        projectId: opts.projectId,
        worktreeId: opts.worktreeId,
        chatId: opts.chatId,
      },
      (diagnostic) =>
        getExecutionObservabilityIngest().recordSessionDiagnostic(diagnostic),
      nativeClaudeSession,
    );
    let lifecycleProducerReleased = false;
    let activeProcessOwner = Symbol('native-claude-process');
    let turnEpoch = 0;
    let skillUsageDisposed = false;
    let managedDelegationDetached = false;
    const stopTerminalWaiters: ClaudeStopTerminalWaiter[] = [];
    const stopOperations: Array<{
      fence: ClaudeStopFence;
      promise: Promise<ClaudeStopOutcome>;
    }> = [];

    const disposeSkillUsage = (): void => {
      if (skillUsageDisposed) return;
      skillUsageDisposed = true;
      skillUsage.dispose();
    };
    const detachManagedDelegation = (): void => {
      if (managedDelegationDetached || !managedDelegation) return;
      managedDelegationDetached = true;
      managedDelegation.detach();
    };
    const releaseLifecycleProducer = (): void => {
      if (lifecycleProducerReleased || !ownsSession()) return;
      lifecycleProducerReleased = true;
      releaseClaudeTurnLifecycleProducer(lifecycleScope);
    };
    const advanceTurnEpoch = (supersedesStop: boolean): void => {
      turnEpoch += 1;
      if (supersedesStop) {
        for (const waiter of stopTerminalWaiters) waiter.superseded = true;
      }
    };
    const getForegroundFenceIdentity = (): {
      turnId: string | undefined;
      userMessageId: string | undefined;
    } => {
      if (runningTurn) {
        return {
          turnId: runningTurn.id,
          userMessageId:
            runningTurn.origin === 'autonomous'
              ? runningTurn.id
              : runningTurn.userMessageId,
        };
      }
      const pendingMessage =
        pendingTurn ??
        (runningTurnTerminalReceived ? undefined : activeTurn) ??
        messageQueue[0];
      return {
        turnId: undefined,
        userMessageId:
          pendingMessage?.userMessageId ?? pendingMessage?.submissionId,
      };
    };
    const captureFence = (): ClaudeStopFence => {
      const identity = getForegroundFenceIdentity();
      return {
        processOwner: activeProcessOwner,
        turnId: identity.turnId,
        userMessageId: identity.userMessageId,
        turnEpoch,
      };
    };
    const isFenceCurrent = (fence: ClaudeStopFence): boolean => {
      if (
        !nativeClaudeSession ||
        !ownsSession() ||
        destroyRequested ||
        queryLoopExited ||
        abortController.signal.aborted ||
        activeProcessOwner !== fence.processOwner ||
        turnEpoch !== fence.turnEpoch
      )
        return false;
      const current = getForegroundFenceIdentity();
      if (fence.turnId !== undefined) return current.turnId === fence.turnId;
      return (
        current.turnId === undefined &&
        current.userMessageId === fence.userMessageId
      );
    };
    const isCapturedDeadQueryFenceCurrent = (
      fence: ClaudeStopFence,
    ): boolean => {
      const currentSessionOwner = sessionOwners.get(key);
      return (
        nativeClaudeSession &&
        !destroyRequested &&
        activeProcessOwner === fence.processOwner &&
        turnEpoch === fence.turnEpoch &&
        (queryLoopExited || abortController.signal.aborted) &&
        (currentSessionOwner === sessionOwner ||
          (queryLoopExited && currentSessionOwner === undefined))
      );
    };
    const lifecycleBinding = (): TurnBinding | undefined =>
      lifecycleTracker?.current();
    const publishLifecycleTurnStarted = (
      binding: TurnBinding,
      phase: 'start' | 'binding-update',
    ): void => {
      if (!lifecycleProducer) return;
      lifecycleProducer.turnStarted({
        ...binding,
        phase,
        startedAtMs: lifecycleTurnStartedAtMs ?? Date.now(),
      });
      if (
        binding.binding === 'bound' &&
        binding.userMessageIds.length > 0 &&
        lifecycleRouteSession &&
        lifecycleBindingGeneration
      )
        observeRoutedTurnBinding(
          lifecycleScope,
          lifecycleRouteSession,
          binding.userMessageIds,
          lifecycleBindingGeneration,
          binding.turnId,
        );
    };
    const publishLifecycleBindingUpdate = (
      binding: TurnBinding | undefined,
    ): void => {
      if (!binding || !lifecycleTracker || !lifecycleProducer) return;
      lifecycleTurnStartedAtMs ??= Date.now();
      publishLifecycleTurnStarted(binding, 'binding-update');
    };
    const openLifecycleTurnForRunningTurn = (): void => {
      if (!runningTurn || !lifecycleTracker || !lifecycleProducer) return;
      const current = lifecycleBinding();
      if (current?.turnId === runningTurn.id) return;
      lifecycleTurnStartedAtMs = Date.now();
      const binding = lifecycleTracker.openTurn(
        runningTurn.id,
        pendingWakeCause,
      );
      pendingWakeCause = undefined;
      publishLifecycleTurnStarted(binding, 'start');
    };
    const publishResultFallbackState = (turnId: string | undefined): void => {
      if (
        !lifecycleProducer ||
        nativeSessionStateObserved ||
        (turnId !== undefined && lastResultFallbackStateTurnId === turnId)
      )
        return;
      if (turnId !== undefined) lastResultFallbackStateTurnId = turnId;
      lifecycleProducer.sessionState({
        state: 'idle',
        ...(turnId ? { observedDuringTurnId: turnId } : {}),
        source: 'result-fallback',
      });
    };
    const publishLifecycleTerminal = (
      data: Record<string, unknown>,
      turn: RunningClaudeTurn | undefined,
      fallback = false,
    ): string | undefined => {
      if (!lifecycleProducer || !lifecycleTracker) return undefined;
      const causeBeforeSeal = lifecycleTracker.current()?.spawnedBy;
      const binding = lifecycleTracker.sealAtResult(
        fallback
          ? {}
          : {
              ...(readClaudeLifecycleOriginKind(data)
                ? { originKind: readClaudeLifecycleOriginKind(data) }
                : {}),
              ...(readClaudeLifecycleResultIndex(data) !== undefined
                ? { resultIndex: readClaudeLifecycleResultIndex(data) }
                : {}),
            },
        fallback
          ? undefined
          : (readClaudePeerWakeCause(data) ??
              (isClaudeTaskEventResult(data)
                ? eventTasks?.eventCause()
                : undefined)),
      );
      if (!binding) return undefined;
      publishResultFallbackState(turn?.id ?? binding.turnId);
      const reason =
        typeof data.terminal_reason === 'string'
          ? data.terminal_reason
          : typeof data.error === 'string'
            ? data.error
            : typeof data.result === 'string'
              ? data.result
              : undefined;
      const stopped =
        getChatTurnAuditStatus(data) === 'interrupted' ||
        (turn !== undefined &&
          stopTerminalWaiters.some((waiter) =>
            fenceTargetsTurn(waiter.fence, turn, undefined),
          ));
      if (binding.spawnedBy !== undefined && causeBeforeSeal === undefined)
        publishLifecycleTurnStarted(binding, 'binding-update');
      lifecycleProducer.turnEnded({
        ...binding,
        endedAtMs: Date.now(),
        ...(typeof data.duration_ms === 'number' &&
        Number.isFinite(data.duration_ms)
          ? { durationMs: data.duration_ms }
          : {}),
        outcome:
          fallback || abortController.signal.aborted || stopped
            ? 'cancelled'
            : (data.type === 'error' || data.is_error === true) &&
                !isPlanHandoffResult(data)
              ? 'failed'
              : 'completed',
        ...(reason ? { terminalReason: reason } : {}),
        source: fallback ? 'abort-fallback' : 'result',
      });
      return binding.origin === 'autonomous' && binding.spawnedBy !== undefined
        ? binding.turnId
        : undefined;
    };

    let accountProxyConnectionId: string | undefined;
    const messageQueue: QueuedClaudeMessage[] = [];
    const pickedOrdinaryMessages = new Map<string, PickedClaudeMessage>();
    const legacyPickedOrdinaryMessages: PickedClaudeMessage[] = [];
    const pendingOrdinaryMessages = new Set<QueuedClaudeMessage>();
    const stoppedOrdinaryMessages = new WeakSet<QueuedClaudeMessage>();
    const consumedExecutionOverrides = new WeakSet<QueuedClaudeMessage>();
    const skillUsage = createSkillUsageTracker(opts);
    let waitingForMessage:
      | ((msg: QueuedClaudeMessage | undefined) => void)
      | null = null;
    abortController.signal.addEventListener(
      'abort',
      () => {
        waitingForMessage?.(undefined);
        waitingForMessage = null;
      },
      { once: true },
    );
    let queryRef: Query | null = null;
    let approvalSessionRef: ApprovalSessionHandle | null = null;
    let turnCalls = new AbortController();
    const endTurnCalls = (): void => {
      turnCalls.abort();
    };
    let rtkEnabled = opts.rtkEnabled !== false;
    let activeTurn: QueuedClaudeMessage | undefined;
    const receivedTerminalTurns = new WeakSet<QueuedClaudeMessage>();
    let pendingTurn: QueuedClaudeMessage | undefined;
    let lastCreditsFailureTurn: QueuedClaudeMessage | undefined;
    let lastCreditsFailureOwner: ClaudeCreditsTurnOwner | undefined;
    let runningTurn: RunningClaudeTurn | undefined;
    let runningTurnTerminalReceived = false;
    let latestDispatchedUserMessageId: string | undefined;
    let lastDispatchedMessage: QueuedClaudeMessage | undefined;
    let hasStartedRunningTurn = false;
    let warnedMissingAutonomousMessage = false;
    let runningTurnStartEffect: (() => void) | undefined;
    let destroyRequested = false;
    let queryLoopExited = false;
    let currentModel: ChatModel | undefined = opts.model;
    let currentSelectedModel: ChatModel | undefined =
      opts.selectedModel ?? opts.model;
    let liveFallbackModel: string | undefined;
    let reappliedFallbackModel: string | undefined;
    let currentPlanMode = opts.planMode ?? false;
    let currentThinkingLevel: ThinkingLevel = opts.thinkingLevel ?? 'high';
    let currentApprovalMode: ApprovalMode = opts.approvalMode ?? 'ask';
    let planModeEnabled = opts.planMode === true;
    let currentAiCreditsRouted = false;
    let currentHostedAiCreditsRouted = false;
    let typedSteerDispatch:
      | {
          readonly userMessageId: string;
          readonly model: ChatModel | undefined;
        }
      | undefined;
    let currentNativeAuthFallback = false;
    let currentGatewayRoute: ClaudeGatewayRouteIdentity | undefined;
    let gatewayTurns: ClaudeGatewayTurnTracker<QueuedClaudeMessage> | undefined;
    const creditsRecoveryTurns = new WeakSet<ClaudeCreditsTurnOwner>();
    const creditsDiagnosticTurns = new WeakSet<ClaudeCreditsTurnOwner>();
    let uncorrelatedCreditsRecovery = false;
    let uncorrelatedCreditsDiagnostic = false;
    let lastClaudeRejectedResetsAt: number | undefined;
    let currentProviderSessionId = opts.sdkSessionId;
    const hostedProcesses = new Set<SpawnedProcess>();
    const providerType = this.providerType;
    const spawnHostedProcess = (
      options: SpawnOptions,
      onStarted?: () => void,
    ): SpawnedProcess => {
      const context = {
        sessionKey: key,
        sessionInstanceId: getSessionInstanceId(session),
        providerType,
      };
      const process = spawnClaudeCodeProcessOffMain(options, {
        ...context,
        isRegistered: () => keyOwnership() === 'registered',
        recordDiagnostic: (diagnostic): void => {
          recordHostedClaudeProcessDiagnostic(context, diagnostic);
          if (diagnostic.kind === 'claude_process_started') onStarted?.();
        },
      });
      hostedProcesses.add(process);
      process.on('exit', (code, signal) => {
        if (
          ownsSession() &&
          keyOwnership() === 'registered' &&
          !destroyRequested &&
          !abortController.signal.aborted
        ) {
          const cause =
            signal !== null
              ? 'external_signal'
              : code !== null && code !== 0
                ? 'crash'
                : undefined;
          if (cause) {
            try {
              markSessionTeardownCause(key, cause);
            } catch {}
          }
        }
        hostedProcesses.delete(process);
      });
      return process;
    };
    const reapHostedProcesses = (): void => {
      for (const process of Array.from(hostedProcesses))
        reapClaudeCliAfterLoopExit(process, key);
      hostedProcesses.clear();
    };
    const keyOwnership = (): SessionKeyOwnership =>
      getSessionKeyOwnership(key, session);
    const ownedKey: OwnedSessionKey = {
      ...createOwnedTurnState(key, () => session),
      release(): void {
        if (queryRef && queryRefs.get(key) === queryRef) queryRefs.delete(key);
        const ownership = keyOwnership();
        if (ownership === 'replaced') {
          logMainProcessWarn(
            `[claude-session] A replacement registered under ${key} before this session's teardown; leaving its state`,
          );
          return;
        }
        if (ownsSession()) {
          rejectAllForSession(key);
          trackedPlansBySession.delete(key);
          getMcpHttpProxyService().unregisterRoutesForSession(key);
          getCodexGatewayProxyService().unregisterRoutesForSession(key);
          getMcpHttpProxyService().unregisterCanopyWorktreeSessionRoute(key);
        }
        if (ownership === 'registered') unregisterSession(key);
      },
    };
    const withholdCreditForAdmission = (
      admission: void | Promise<void>,
    ): void => {
      if (!admission || typeof admission.then !== 'function') return;
      const inFlightLimitBytes = isChatEventBacklogCapped(key)
        ? 0
        : Math.max(
            CLAUDE_STDOUT_IN_FLIGHT_LIMIT_BYTES,
            CLAUDE_RECEIPT_READ_AHEAD_BYTES,
          );
      for (const process of Array.from(hostedProcesses)) {
        withholdClaudeProcessStdoutCreditUntil(
          process,
          admission,
          inFlightLimitBytes,
        );
      }
    };
    let managedDelegation: ManagedDelegationSession | undefined;
    const terminalWaiters = new Set<() => void>();
    const pendingTerminalAdmissions = new Set<ClaudeEventReceipt>();
    const fenceTargetsTurn = (
      fence: ClaudeStopFence,
      turn: RunningClaudeTurn | undefined,
      eventTurn: QueuedClaudeMessage | undefined,
    ): boolean => {
      if (!turn) return false;
      if (fence.turnId !== undefined) return turn.id === fence.turnId;
      if (fence.userMessageId === undefined) return false;
      return (
        turn.id === fence.userMessageId ||
        turn.userMessageId === fence.userMessageId ||
        eventTurn?.userMessageId === fence.userMessageId ||
        eventTurn?.submissionId === fence.userMessageId
      );
    };
    const signalStopTerminalReceipt = (receipt: ClaudeEventReceipt): void => {
      for (const waiter of stopTerminalWaiters) {
        if (
          fenceTargetsTurn(waiter.fence, receipt.runningTurn, receipt.eventTurn)
        ) {
          waiter.terminalReceived = true;
          waiter.resolve();
        }
      }
    };
    const publishLifecycleReceipt = (
      data: unknown,
      receipt: ClaudeEventReceipt,
    ): void => {
      if (
        !nativeClaudeSession ||
        !lifecycleTracker ||
        !lifecycleProducer ||
        !isRecord(data) ||
        data.parent_tool_use_id != null
      )
        return;

      const sessionState = readClaudeLifecycleSessionState(data);
      if (sessionState) {
        nativeSessionStateObserved = true;
        lifecycleProducer.sessionState({
          state: sessionState,
          ...(receipt.runningTurn
            ? { observedDuringTurnId: receipt.runningTurn.id }
            : {}),
          source: 'provider',
        });
      }

      if (isClaudeRootTerminalEvent(data) || isClaudeRootErrorEvent(data)) {
        const wakeTurnId = publishLifecycleTerminal(data, receipt.runningTurn);
        if (wakeTurnId !== undefined) receipt.wakeTurnId = wakeTurnId;
      }
    };
    const settleTerminalWaiters = (): void => {
      if (
        !queryLoopExited &&
        (runningTurn || pendingTerminalAdmissions.size > 0)
      )
        return;
      if (queryLoopExited) pendingTerminalAdmissions.clear();
      terminalWaiters.forEach((settle) => settle());
      terminalWaiters.clear();
    };
    const queueOrderBinding = (turn: RunningClaudeTurn): TurnBinding => ({
      turnId: turn.id,
      origin: turn.origin,
      binding: turn.userMessageId === undefined ? 'unbound' : 'bound',
      submissionIds: [],
      userMessageIds:
        turn.userMessageId === undefined ? [] : [turn.userMessageId],
      providerUserMessageUuids: [],
    });
    const publishQueueOrderTurnEnded = (
      turn: RunningClaudeTurn,
      terminal: Record<string, unknown> | undefined,
    ): void => {
      if (!queueOrderLifecycleProducer) return;
      const reason =
        terminal === undefined
          ? undefined
          : typeof terminal.terminal_reason === 'string'
            ? terminal.terminal_reason
            : typeof terminal.error === 'string'
              ? terminal.error
              : typeof terminal.result === 'string'
                ? terminal.result
                : undefined;
      queueOrderLifecycleProducer.turnEnded({
        ...queueOrderBinding(turn),
        endedAtMs: Date.now(),
        outcome:
          terminal === undefined ||
          abortController.signal.aborted ||
          getChatTurnAuditStatus(terminal) === 'interrupted'
            ? 'cancelled'
            : (terminal.type === 'error' || terminal.is_error === true) &&
                !isPlanHandoffResult(terminal)
              ? 'failed'
              : 'completed',
        ...(reason ? { terminalReason: reason } : {}),
        source: terminal === undefined ? 'abort-fallback' : 'result',
      });
      queueOrderLifecycleProducer.sessionState({
        state: 'idle',
        observedDuringTurnId: turn.id,
        source: 'result-fallback',
      });
    };
    const startRunningTurn = (
      turn: RunningClaudeTurn,
      startSkillUsage?: (turnId: string) => void,
    ): boolean => {
      if (runningTurn) return false;
      runningTurn = turn;
      runningTurnTerminalReceived = false;
      notifySteeringEligibilityChanged(key);
      hasStartedRunningTurn = true;
      lastCreditsFailureOwner = undefined;
      runningTurnStartEffect?.();
      if (startSkillUsage) startSkillUsage(turn.id);
      else if (turn.origin === 'autonomous')
        skillUsage.startTurn(turn.id, false);
      queueOrderLifecycleProducer?.turnStarted({
        ...queueOrderBinding(turn),
        phase: 'start',
        startedAtMs: Date.now(),
      });
      return true;
    };
    const startRunningTurnForInit = (): boolean => {
      if (runningTurn) return false;
      const executionOverrideFor = (
        message: QueuedClaudeMessage | undefined,
      ): string | undefined => {
        if (
          !message?.lifecycleExecutionId ||
          consumedExecutionOverrides.has(message)
        )
          return undefined;
        consumedExecutionOverrides.add(message);
        return message.lifecycleExecutionId;
      };
      if (!nativeClaudeSession) {
        const picked = legacyPickedOrdinaryMessages.shift();
        if (picked) {
          const message = picked.message;
          const lifecycleExecutionId = executionOverrideFor(message);
          return startRunningTurn(
            {
              id: lifecycleExecutionId ?? message.userMessageId ?? randomUUID(),
              origin: 'user',
              ...(lifecycleExecutionId ? { lifecycleExecutionId } : {}),
              ...(message.userMessageId
                ? { userMessageId: message.userMessageId }
                : {}),
              pickedMessage: message,
            },
            picked.startSkillUsage,
          );
        }
      }
      const lifecycleExecutionId = executionOverrideFor(activeTurn);
      return startRunningTurn({
        id: lifecycleExecutionId ?? randomUUID(),
        origin: 'autonomous',
        ...(lifecycleExecutionId ? { lifecycleExecutionId } : {}),
      });
    };
    const retirePickedMessages = (data: unknown): void => {
      let retiredUuids: string[] = [];
      if (isClaudeRootTerminalEvent(data) || isClaudeContinuedResult(data)) {
        const consumed: unknown = data.user_message_uuids;
        if (Array.isArray(consumed)) {
          const strings = consumed.filter(
            (uuid: unknown): uuid is string => typeof uuid === 'string',
          );
          if (strings.length === consumed.length) retiredUuids = strings;
        } else if (
          consumed === undefined &&
          typeof data.user_message_uuid === 'string'
        ) {
          retiredUuids = [data.user_message_uuid];
        }
      } else if (
        isRecord(data) &&
        data.parent_tool_use_id == null &&
        data.type === 'command_lifecycle' &&
        data.state === 'cancelled' &&
        typeof data.command_uuid === 'string'
      ) {
        retiredUuids = [data.command_uuid];
      }
      if (retiredUuids.length === 0) return;
      const retired: ReadonlySet<string> = new Set<string>(retiredUuids);
      pickedOrdinaryMessages.forEach(
        (picked: PickedClaudeMessage, submissionId: string) => {
          if (
            retired.has(submissionId) ||
            (picked.deliveryUuid !== undefined &&
              retired.has(picked.deliveryUuid))
          )
            pickedOrdinaryMessages.delete(submissionId);
        },
      );
      for (
        let index = legacyPickedOrdinaryMessages.length - 1;
        index >= 0;
        index -= 1
      ) {
        const picked = legacyPickedOrdinaryMessages[index];
        if (picked?.deliveryUuid && retired.has(picked.deliveryUuid))
          legacyPickedOrdinaryMessages.splice(index, 1);
      }
    };
    const ensureRunningTurnForToolCall = (): boolean => {
      if (
        runningTurn ||
        destroyRequested ||
        queryLoopExited ||
        abortController.signal.aborted
      )
        return false;
      const started = startRunningTurnForInit();
      if (started) openLifecycleTurnForRunningTurn();
      return started;
    };
    const startUserRunningTurnFromSteering = (userMessageId: string): void => {
      if (runningTurn) return;
      const lifecycleExecutionId =
        activeTurn?.lifecycleExecutionId &&
        !consumedExecutionOverrides.has(activeTurn)
          ? activeTurn.lifecycleExecutionId
          : undefined;
      if (lifecycleExecutionId && activeTurn)
        consumedExecutionOverrides.add(activeTurn);
      startRunningTurn(
        {
          id: lifecycleExecutionId ?? userMessageId,
          origin: 'user',
          userMessageId,
          ...(lifecycleExecutionId ? { lifecycleExecutionId } : {}),
          pickedMessage: activeTurn,
        },
        (turnId) => skillUsage.startTurn(turnId, false),
      );
    };
    const bindRunningTurnToLifecycleEvidence = (
      binding: TurnBinding | undefined,
    ): void => {
      if (
        !binding ||
        binding.binding !== 'bound' ||
        binding.origin !== 'user' ||
        !runningTurn ||
        binding.turnId !== runningTurn.id
      )
        return;

      let picked: PickedClaudeMessage | undefined;
      for (const submissionId of binding.submissionIds) {
        picked = pickedOrdinaryMessages.get(submissionId);
        if (picked) break;
      }
      const userMessageId =
        binding.userMessageIds[0] ?? picked?.message.userMessageId;
      const turn = runningTurn;
      runningTurn = {
        ...turn,
        origin: 'user',
        ...(userMessageId ? { userMessageId } : {}),
        ...(picked ? { pickedMessage: picked.message } : {}),
      };
      if (picked) {
        for (const submissionId of binding.submissionIds)
          pickedOrdinaryMessages.delete(submissionId);
        skillUsage.endTurn();
        picked.startSkillUsage(turn.id);
      }
      notifySteeringEligibilityChanged(key);
    };
    const publishLifecycleBindingEvidence = (
      binding: TurnBinding | undefined,
    ): void => {
      publishLifecycleBindingUpdate(binding);
      bindRunningTurnToLifecycleEvidence(binding);
    };
    const observeLifecycleBindingEvidence = (data: unknown): void => {
      if (
        !nativeClaudeSession ||
        !lifecycleTracker ||
        !isRecord(data) ||
        data.parent_tool_use_id != null
      )
        return;

      const userMessageUuids: string[] = [];
      if (
        data.type === 'command_lifecycle' &&
        data.state === 'started' &&
        typeof data.command_uuid === 'string'
      )
        userMessageUuids.push(data.command_uuid);
      if (typeof data.user_message_uuid === 'string')
        userMessageUuids.push(data.user_message_uuid);
      if (Array.isArray(data.user_message_uuids)) {
        userMessageUuids.push(
          ...data.user_message_uuids.filter(
            (uuid): uuid is string => typeof uuid === 'string',
          ),
        );
      }
      if (userMessageUuids.length > 0)
        publishLifecycleBindingEvidence(
          lifecycleTracker.observeUserMessageUuids(userMessageUuids),
        );
      const bindingLimitDiagnostic =
        lifecycleTracker.consumeBindingLimitDiagnostic();
      if (bindingLimitDiagnostic) {
        const turn = lifecycleTracker.current();
        const evidence = JSON.stringify({
          rejectedInputCount: bindingLimitDiagnostic.rejectedInputCount,
          providerUserMessageUuids:
            bindingLimitDiagnostic.providerUserMessageUuids,
          userMessageIds: bindingLimitDiagnostic.userMessageIds,
          submissionIds: bindingLimitDiagnostic.submissionIds,
          truncated: bindingLimitDiagnostic.truncated,
        });
        try {
          getExecutionObservabilityIngest().recordSessionDiagnostic({
            version: 1,
            timestamp: new Date().toISOString(),
            kind: 'chat_event_dropped',
            sessionKey: key,
            projectId: opts.projectId,
            worktreeId: opts.worktreeId,
            chatId: opts.chatId,
            providerType: 'claude',
            chatEventDropGate: 'canonical_admission_rejected',
            chatEventDropReason: 'claude_binding_input_limit_exceeded',
            eventType: 'claude_binding_limit',
            error: evidence,
            ...(turn ? { providerTurnId: turn.turnId } : {}),
          });
        } catch {}
      }
    };
    const clearRunningTurn = (terminal?: Record<string, unknown>): void => {
      const turn = runningTurn;
      runningTurn = undefined;
      if (turn && terminal === undefined)
        publishLifecycleTerminal(
          { type: 'result', result: 'Session ended' },
          turn,
          true,
        );
      if (turn) publishQueueOrderTurnEnded(turn, terminal);
      if (ownsSession()) notifySteeringEligibilityChanged(key);
      skillUsage.endTurn();
      settleTerminalWaiters();
    };
    const fenceSteeringForTerminal = (data: unknown): void => {
      if (
        !runningTurn ||
        runningTurnTerminalReceived ||
        !isRecord(data) ||
        data.parent_tool_use_id != null ||
        !(isClaudeRootErrorEvent(data) || isClaudeRootTerminalEvent(data))
      )
        return;
      runningTurnTerminalReceived = true;
      notifySteeringEligibilityChanged(key);
    };
    const getManagedCurrentMessage = (): string | undefined => {
      if (!runningTurn) return undefined;
      if (runningTurn.origin === 'user') return runningTurn.userMessageId;
      if (latestDispatchedUserMessageId !== undefined)
        return latestDispatchedUserMessageId;
      if (!warnedMissingAutonomousMessage) {
        warnedMissingAutonomousMessage = true;
        logMainProcessWarn(
          '[claude-session] Autonomous Claude turn has no dispatched user message',
        );
      }
      return runningTurn.id;
    };
    const inputDelivery = new ClaudeInputDelivery(
      randomUUID(),
      onEvent,
      (userMessageId) => {
        if (runningTurn) return false;
        activeTurn = { text: '', userMessageId };
        lastClaudeRejectedResetsAt = undefined;
        ownedKey.markTurnActive(userMessageId);
        startUserRunningTurnFromSteering(userMessageId);
        return true;
      },
      () => notifySteeringEligibilityChanged(key),
    );
    const lifecycleBindingGeneration = inputDelivery.generation;
    const steerContinuation = new ClaudeSteerContinuation(
      (frame) =>
        isClaudeRootTerminalEvent(frame) || isClaudeRootErrorEvent(frame),
    );

    const readLedgerSettings = (): LedgerChatSettings => ({
      model: currentModel ?? null,
      thinkingEffort: clampThinkingLevelForModel(
        currentThinkingLevel,
        currentModel,
        'claude',
        currentAiCreditsRouted,
      ),
      planMode: planModeEnabled,
    });

    const applyCurrentThinkingFlagSettings = async (): Promise<void> => {
      if (!queryRef) return;
      await queryRef.applyFlagSettings(
        buildClaudeThinkingFlagSettings(
          clampThinkingLevelForModel(
            currentThinkingLevel,
            currentModel,
            'claude',
            currentAiCreditsRouted,
          ),
        ),
      );
    };

    const applyModelToQuery = async (
      model: ChatModel,
      reappliedAfterFallbackModel?: string,
    ): Promise<void> => {
      reappliedFallbackModel = reappliedAfterFallbackModel;
      liveFallbackModel = undefined;
      if (!queryRef) return;
      const invocation = await prepareInvocation(model, 'model-change');
      await queryRef.setModel(invocation.sdkModel ?? model);
      await applyCurrentThinkingFlagSettings();
    };

    const reapplySelectedModelAfterFallback = async (): Promise<void> => {
      const fallbackModel = liveFallbackModel;
      const model = claudeModelToReapplyAfterFallback({
        fallbackModel,
        selectedModel: currentModel,
        reappliedFallbackModel,
      });
      if (model === undefined) return;
      try {
        await applyModelToQuery(model, fallbackModel);
      } catch (error: unknown) {
        logMainProcessWarn(
          '[claude-session] Could not apply the selected model after a fallback',
          error,
        );
      }
    };

    const sendMessage = (
      text: string,
      sendOptions?: AgentSessionSendOptions,
    ): void => {
      bindInMemoryAttachments(
        isRecord(opts.pipelineEditorRuntime)
          ? opts.pipelineEditorRuntime.workflowAttachments
          : undefined,
        sendOptions?.userMessageId,
        sendOptions?.inMemoryAttachments,
      );
      advanceTurnEpoch(true);
      typedSteerDispatch = sendOptions?.userMessageId
        ? { userMessageId: sendOptions.userMessageId, model: currentModel }
        : undefined;
      const queuedMessage: QueuedClaudeMessage = {
        text,
        submissionId: randomUUID(),
        localSendEpoch: turnEpoch,
        countsTowardSkillUsage: sendOptions?.countsTowardSkillUsage === true,
        ...(sendOptions?.lifecycleExecutionId
          ? { lifecycleExecutionId: sendOptions.lifecycleExecutionId }
          : {}),
        ...(sendOptions?.userMessageId
          ? { userMessageId: sendOptions.userMessageId }
          : {}),
      };
      messageQueue.push(queuedMessage);
      pendingOrdinaryMessages.add(queuedMessage);
      pendingTurn ??= queuedMessage;
      firstPrompt.markQueued();
      if (queuedMessage.userMessageId !== undefined)
        for (const [uuid, id] of Array.from(deliveredMessageIds))
          if (id === queuedMessage.userMessageId)
            deliveredMessageIds.delete(uuid);
      ownedKey.noteSessionMessageQueued(messageQueue.length);
      if (waitingForMessage) {
        const resolver = waitingForMessage;
        waitingForMessage = null;
        resolver(messageQueue.shift());
        ownedKey.noteSessionMessageQueued(messageQueue.length);
      }
    };

    const withdrawPendingOrdinaryMessagesForStop = (
      fence: ClaudeStopFence,
    ): void => {
      const queuedCountBeforeSweep = messageQueue.length;
      pendingOrdinaryMessages.forEach((message: QueuedClaudeMessage) => {
        if (
          message.localSendEpoch !== undefined &&
          message.localSendEpoch <= fence.turnEpoch
        ) {
          stoppedOrdinaryMessages.add(message);
          pendingOrdinaryMessages.delete(message);
        }
      });
      for (let index = messageQueue.length - 1; index >= 0; index--) {
        const message = messageQueue[index];
        if (message && stoppedOrdinaryMessages.has(message))
          messageQueue.splice(index, 1);
      }
      if (pendingTurn && stoppedOrdinaryMessages.has(pendingTurn))
        pendingTurn = messageQueue[0];
      if (messageQueue.length !== queuedCountBeforeSweep)
        ownedKey.noteSessionMessageQueued(messageQueue.length);
    };

    const receiveEvent = (data: unknown): ClaudeEventReceipt => {
      const receivedAtMonotonicMs = performance.now();
      fenceSteeringForTerminal(data);
      pendingWakeCause = readClaudeWakeCause(data) ?? pendingWakeCause;
      const startedCommand = readClaudeStartedCommandUuid(data);
      if (
        startedCommand !== undefined &&
        lifecycleTracker?.isOwnSend(startedCommand) === false
      )
        pendingWakeCause = eventTasks?.scheduledCause() ?? pendingWakeCause;
      eventTasks?.observe(data);
      if (isClaudeRootInitEvent(data)) {
        advanceTurnEpoch(true);
        startRunningTurnForInit();
        openLifecycleTurnForRunningTurn();
      }
      const sessionFallback = readClaudeSessionModelFallback(data);
      if (sessionFallback?.subtype === 'model_fallback')
        liveFallbackModel = sessionFallback.fallbackModel;
      inputDelivery.receive(data);
      managedDelegation?.observe(data, runningTurn?.id);
      observeLifecycleBindingEvidence(data);
      retirePickedMessages(data);
      if (
        typeof data === 'object' &&
        data !== null &&
        'type' in data &&
        data.type === 'system' &&
        'subtype' in data &&
        data.subtype === 'init' &&
        'session_id' in data &&
        typeof data.session_id === 'string' &&
        (!('parent_tool_use_id' in data) || data.parent_tool_use_id == null)
      ) {
        currentProviderSessionId = data.session_id;
      }
      const hostedFailure = currentHostedAiCreditsRouted
        ? detectClaudeHostedNoBillingSource(data)
        : null;
      const normalizedData = hostedFailure
        ? withProxyFailureRestored(data, hostedFailure, 'claude')
        : data;
      const creditsFailure =
        currentAiCreditsRouted &&
        detectAiCreditsNoBillingSource(normalizedData);
      const runningMessage =
        runningTurn?.pickedMessage ??
        (runningTurn?.origin === 'user' &&
        runningTurn.userMessageId === activeTurn?.userMessageId
          ? activeTurn
          : undefined);
      const activeReceiptTurn =
        activeTurn && !receivedTerminalTurns.has(activeTurn)
          ? activeTurn
          : undefined;
      let eventTurn =
        nativeClaudeSession && runningTurn
          ? runningMessage
          : (runningMessage ??
            activeReceiptTurn ??
            (creditsFailure ? lastCreditsFailureTurn : undefined) ??
            pendingTurn);
      const creditsOwner =
        runningTurn ??
        lastCreditsFailureOwner ??
        (!hasStartedRunningTurn ? lastDispatchedMessage : undefined);
      if (creditsFailure && eventTurn) lastCreditsFailureTurn = eventTurn;
      if (creditsFailure && creditsOwner)
        lastCreditsFailureOwner = creditsOwner;
      if (
        isRecord(data) &&
        data.type === 'result' &&
        !isAiCreditsFailureEventShape(data, 'claude')
      )
        lastCreditsFailureTurn = undefined;
      let gatewayTurnFailure: GatewayTurnFailedEventData | undefined;
      if (gatewayTurns && isRecord(data)) {
        if (
          data.parent_tool_use_id != null ||
          isClaudeTaskNotificationPreludeResult(data) ||
          isClaudeContinuedResult(data)
        )
          gatewayTurns.markUncertain();
        if (isClaudeRootTerminalEvent(data) || isClaudeRootErrorEvent(data)) {
          const tracked = gatewayTurns.take(
            data,
            runningMessage,
            runningTurn?.origin === 'autonomous',
          );
          if (tracked) {
            const { prompt: message, route, evidence } = tracked;
            eventTurn = message;
            if (
              message.userMessageId &&
              !receivedTerminalTurns.has(message) &&
              !abortController.signal.aborted &&
              !destroyRequested &&
              !stopTerminalWaiters.some((waiter) =>
                fenceTargetsTurn(waiter.fence, runningTurn, message),
              )
            ) {
              gatewayTurnFailure = buildClaudeGatewayTurnFailure(
                route,
                message.userMessageId,
                data,
                evidence,
              );
            }
          }
        }
      }
      const answeredUuid =
        nativeClaudeSession &&
        isRecord(data) &&
        data.parent_tool_use_id == null &&
        typeof data.user_message_uuid === 'string'
          ? data.user_message_uuid
          : startedCommand;
      const receipt: ClaudeEventReceipt = {
        receivedAtMonotonicMs,
        eventTurn,
        runningTurn,
        creditsOwner,
        gatewayTurnFailure,
        answeredMessageId:
          answeredUuid === undefined
            ? undefined
            : deliveredMessageIds.get(answeredUuid),
        hasForegroundTurn:
          activeReceiptTurn !== undefined || pendingTurn !== undefined,
      };
      if (isClaudeRootTerminalEvent(data) || isClaudeRootErrorEvent(data)) {
        advanceTurnEpoch(false);
        signalStopTerminalReceipt(receipt);
        publishLifecycleReceipt(data, receipt);
        pendingTerminalAdmissions.add(receipt);
        if (eventTurn) receivedTerminalTurns.add(eventTurn);
        if (receipt.runningTurn) clearRunningTurn(data);
      } else {
        publishLifecycleReceipt(data, receipt);
      }
      return Object.freeze(receipt);
    };

    const admitEvent = (
      data: unknown,
      terminalLiveness: ChildToolLiveness | undefined,
      receipt: ClaudeEventReceipt,
    ): void | Promise<void> => {
      inputDelivery.observe(data);
      const accountScope = currentAiCreditsRouted ? 'ai_credits' : 'native';
      const hostedFailure = currentHostedAiCreditsRouted
        ? detectClaudeHostedNoBillingSource(data)
        : null;
      const restoredData = hostedFailure
        ? withProxyFailureRestored(data, hostedFailure, 'claude')
        : data;
      const normalizedData = withClaudeAiCreditsFallbackError(
        restoredData,
        currentNativeAuthFallback,
      );
      const creditsFailure =
        accountScope === 'ai_credits' &&
        detectAiCreditsNoBillingSource(normalizedData);
      const { eventTurn } = receipt;
      const creditsOwner = receipt.runningTurn ?? receipt.creditsOwner;
      const { wakeTurnId } = receipt;
      const executionTurnId =
        isClaudeRootTerminalEvent(data) || isClaudeRootErrorEvent(data)
          ? (receipt.runningTurn?.id ?? wakeTurnId)
          : undefined;
      const stampedData = withChildToolLivenessStamp(
        withTurnMetadata(normalizedData, eventTurn),
        opts,
        terminalLiveness,
      );
      const eventData =
        (wakeTurnId !== undefined || executionTurnId !== undefined) &&
        isRecord(stampedData)
          ? {
              ...stampedData,
              ...(wakeTurnId !== undefined
                ? { canopy_wake_turn_id: wakeTurnId }
                : {}),
              ...(executionTurnId !== undefined
                ? { canopy_execution_turn_id: executionTurnId }
                : {}),
            }
          : stampedData;
      if (receipt.answeredMessageId !== undefined && isRecord(eventData))
        attachAnsweredMessageId(eventData, receipt.answeredMessageId);
      if (
        currentHostedAiCreditsRouted &&
        isAiCreditsFailureEventShape(data, 'claude') &&
        (hostedFailure?.code === 'no_billing_source' ||
          readClaudeApiErrorStatus(data) === 402) &&
        !hasClaudeProxyFailureEvidence(data) &&
        !(creditsOwner
          ? creditsDiagnosticTurns.has(creditsOwner)
          : uncorrelatedCreditsDiagnostic)
      ) {
        if (creditsOwner) creditsDiagnosticTurns.add(creditsOwner);
        else uncorrelatedCreditsDiagnostic = true;
        const creditsOwnerId = creditsOwner
          ? 'id' in creditsOwner
            ? creditsOwner.id
            : creditsOwner.userMessageId
          : undefined;
        getExecutionObservabilityIngest().recordSessionDiagnostic({
          version: 1,
          timestamp: new Date().toISOString(),
          kind: 'claude_ai_credits_402',
          sessionKey: key,
          projectId: opts.projectId,
          worktreeId: opts.worktreeId,
          chatId: opts.chatId,
          providerType: 'claude',
          claudeAiCredits402Outcome:
            hostedFailure?.code === 'no_billing_source'
              ? 'inferred_no_billing_source'
              : 'unmatched',
          ...(creditsOwnerId ? { turnUserMessageId: creditsOwnerId } : {}),
        });
      }
      let providerAuthEvent: CanopyAuthFailureEventData | null = null;
      const sideAdmissions: Promise<void>[] = [];
      const trackSideAdmission = (admission: void | Promise<void>): void => {
        if (admission) {
          withholdCreditForAdmission(admission);
          sideAdmissions.push(Promise.resolve(admission));
        }
      };
      const emitDerivedNotice = scopeDerivedNotices(onEvent, eventData);
      const proxyInterruption =
        isRecord(data) &&
        data.type === 'result' &&
        data.is_error === true &&
        data.parent_tool_use_id == null
          ? buildAccountProxyUsageLimitedEntry(
              {
                projectId: opts.projectId,
                worktreeId: opts.worktreeId,
                chatId: opts.chatId,
                provider: 'claude',
                detectedAt: Date.now(),
                accountProxyConnectionId,
                interruptedUserMessageId: activeTurn?.userMessageId,
              },
              data,
            )
          : null;
      if (proxyInterruption) {
        trackSideAdmission(recordUsageLimitedChat(proxyInterruption));
      }
      const resume =
        isClaudeAccountChangeFailureEvent(data) &&
        !isSessionAccountProxyRouted(
          opts.projectId,
          opts.worktreeId,
          opts.chatId,
        )
          ? classifyAccountChangeResume('claude', data, accountScope)
          : null;
      const resumeReason = resume?.reason ?? null;
      const rejectedResetsAt = readClaudeQuotaResetsAt(data);
      if (rejectedResetsAt !== undefined) {
        lastClaudeRejectedResetsAt = rejectedResetsAt;
      }
      if (
        creditsFailure &&
        !(creditsOwner
          ? creditsRecoveryTurns.has(creditsOwner)
          : uncorrelatedCreditsRecovery)
      ) {
        if (creditsOwner) creditsRecoveryTurns.add(creditsOwner);
        else uncorrelatedCreditsRecovery = true;
        trackSideAdmission(
          emitAiCreditsNoBillingSource(emitDerivedNotice, 'claude'),
        );
      }
      if (
        resumeReason === 'usage_limit' &&
        !isOrgGatewayRoute(currentSelectedModel) &&
        detectClaudeQuotaReached(data)
      ) {
        const resetsAt = lastClaudeRejectedResetsAt ?? resume?.resetsAt;
        markProviderQuotaReached(
          'claude',
          resetsAt,
          startQuotaObservation(),
          opts.projectId,
        );
        trackSideAdmission(
          emitAiCreditsUsageLimitReached(emitDerivedNotice, 'claude', resetsAt),
        );
        trackSideAdmission(
          (async (): Promise<void> => {
            const interruptedUserMessageId = activeTurn?.userMessageId;
            const detectedAt = Date.now();
            const usageResumeAccountEmail = peekProviderAccountIdentity(
              'claude',
              opts.projectId,
            )?.accountEmail;
            const workspace = await resolveWorkspaceRecordingSnapshot(
              opts.projectId,
            );
            await recordUsageLimitedChat(
              buildUsageLimitedEntry({
                interruptedUserMessageId,
                projectId: opts.projectId,
                worktreeId: opts.worktreeId,
                chatId: opts.chatId,
                provider: 'claude',
                detectedAt,
                usageResumeAccountEmail,
                resetsAt,
                resumeReason,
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
      if (isRecord(data) && data.type === 'result') {
        lastClaudeRejectedResetsAt = undefined;
      }
      if (resumeReason === 'authentication' && accountScope === 'native') {
        refreshProviderAuthAfterNativeFailure('claude');
        const classification = classifyAgentFailure({
          provider: 'claude',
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
              provider: 'claude',
              detectedAt: Date.now(),
              resumeReason,
              workspaceName: workspace.name,
              ...(workspace.type ? { workspaceType: workspace.type } : {}),
              chatTitle: '',
            }),
          );
        })();
      }
      const stampedProviderAuthEvent = providerAuthEvent
        ? withTurnMetadata(
            withFailureSourceScope(providerAuthEvent, data),
            eventTurn,
          )
        : null;
      const gatewayTurnFailure =
        !creditsFailure &&
        !proxyInterruption &&
        !resumeReason &&
        !abortController.signal.aborted &&
        !destroyRequested
          ? receipt.gatewayTurnFailure
          : undefined;
      if (ownsSession()) ownedKey.recordSessionEvent(eventData);
      const attentionFailure = noteChatSessionEvent(
        {
          projectId: opts.projectId,
          worktreeId: opts.worktreeId,
          chatId: opts.chatId,
        },
        'claude',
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
      const deliverRecordedEvent = (): void | Promise<void> => {
        if (typeof eventData === 'object' && eventData !== null) {
          recordEventReceiptTime(eventData, receipt.receivedAtMonotonicMs);
        }
        const delivery = onEvent(eventData);
        withholdCreditForAdmission(delivery);
        if (gatewayTurnFailure) {
          const deliverGatewayFailure = (): void | Promise<void> => {
            const noticeDelivery = emitDerivedNotice(gatewayTurnFailure);
            withholdCreditForAdmission(noticeDelivery);
            return noticeDelivery;
          };
          return delivery
            ? Promise.resolve(delivery).then(deliverGatewayFailure)
            : deliverGatewayFailure();
        }
        if (stampedProviderAuthEvent) {
          if (delivery && typeof delivery.then === 'function') {
            return Promise.resolve(delivery).then(() => {
              if (
                typeof stampedProviderAuthEvent === 'object' &&
                stampedProviderAuthEvent !== null
              ) {
                recordEventReceiptTime(
                  stampedProviderAuthEvent,
                  receipt.receivedAtMonotonicMs,
                );
              }
              const authDelivery = onEvent(stampedProviderAuthEvent);
              withholdCreditForAdmission(authDelivery);
              return authDelivery;
            });
          }
          if (
            typeof stampedProviderAuthEvent === 'object' &&
            stampedProviderAuthEvent !== null
          ) {
            recordEventReceiptTime(
              stampedProviderAuthEvent,
              receipt.receivedAtMonotonicMs,
            );
          }
          const authDelivery = onEvent(stampedProviderAuthEvent);
          withholdCreditForAdmission(authDelivery);
          return authDelivery;
        }
        return delivery;
      };
      if (sideAdmissions.length > 0) {
        return Promise.all(sideAdmissions).then(deliverRecordedEvent);
      }
      return deliverRecordedEvent();
    };

    const emitEvent = (
      data: unknown,
      terminalLiveness?: ChildToolLiveness,
      receipt: ClaudeEventReceipt = receiveEvent(data),
    ): void | Promise<void> => {
      const finish = (): void => {
        if (pendingTerminalAdmissions.delete(receipt)) settleTerminalWaiters();
      };
      try {
        const admission = admitEvent(data, terminalLiveness, receipt);
        if (admission) return Promise.resolve(admission).finally(finish);
        finish();
        return admission;
      } catch (error: unknown) {
        finish();
        throw error;
      }
    };

    const abortForStopFallback = (
      fence: ClaudeStopFence,
      capturedQuery: Query | null,
      waiter?: {
        superseded: boolean;
        terminalReceived: boolean;
      },
    ): ClaudeStopOutcome => {
      const currentSessionOwner = sessionOwners.get(key);
      const sessionOwnerMatches =
        currentSessionOwner === sessionOwner ||
        (queryLoopExited && currentSessionOwner === undefined);
      const targetStateMatches =
        (turnEpoch === fence.turnEpoch &&
          (isFenceCurrent(fence) ||
            queryLoopExited ||
            abortController.signal.aborted)) ||
        (waiter?.terminalReceived === true && !waiter.superseded);
      const processStillOwnsTarget =
        !waiter?.superseded &&
        nativeClaudeSession &&
        sessionOwnerMatches &&
        !destroyRequested &&
        activeProcessOwner === fence.processOwner &&
        queryRef === capturedQuery &&
        targetStateMatches;
      if (!processStillOwnsTarget) return { outcome: 'interrupted', fence };

      markSessionTeardownCause(key, 'stop');
      if (queryRefs.get(key) === capturedQuery && capturedQuery)
        queryRefs.delete(key);
      queryRef = null;
      inputDelivery.setQuery(undefined);
      inputDelivery.dispose();
      disposeSkillUsage();
      reapHostedProcesses();
      ownedKey.markTurnIdle();

      const fallbackTurnId = fence.turnId ?? fence.userMessageId;
      if (
        lifecycleTracker &&
        lifecycleProducer &&
        fallbackTurnId &&
        lifecycleTracker.current()?.turnId !== fallbackTurnId
      ) {
        lifecycleTurnStartedAtMs = Date.now();
        publishLifecycleTurnStarted(
          lifecycleTracker.openTurn(fallbackTurnId),
          'start',
        );
      }
      publishLifecycleTerminal(
        {
          type: 'result',
          is_error: false,
          result: 'Stop fallback aborted the native Claude query.',
        },
        runningTurn,
        true,
      );
      detachManagedDelegation();
      if (!abortController.signal.aborted) abortController.abort();
      return { outcome: 'fallback-aborted', fence };
    };

    const interruptForStop = (
      fence: ClaudeStopFence,
    ): Promise<ClaudeStopOutcome> => {
      const existing = stopOperations.find(
        (operation) =>
          operation.fence.processOwner === fence.processOwner &&
          operation.fence.turnId === fence.turnId &&
          operation.fence.userMessageId === fence.userMessageId &&
          operation.fence.turnEpoch === fence.turnEpoch,
      );
      if (existing) return existing.promise;

      const operation = (async (): Promise<ClaudeStopOutcome> => {
        const startedAtMs = Date.now();
        const deadlineAtMs = startedAtMs + CLAUDE_STOP_TIMEOUT_MS;
        const capturedQuery = queryRef;
        if (!isFenceCurrent(fence)) {
          if (isCapturedDeadQueryFenceCurrent(fence))
            return abortForStopFallback(fence, capturedQuery);
          return { outcome: 'interrupted', fence };
        }
        if (fence.turnId === undefined && fence.userMessageId === undefined)
          return { outcome: 'interrupted', fence };
        approvalSessionRef?.invalidatePending?.();
        endTurnCalls();

        if (
          !capturedQuery ||
          capturedQuery !== queryRef ||
          activeProcessOwner !== fence.processOwner ||
          queryLoopExited ||
          destroyRequested ||
          abortController.signal.aborted ||
          !inputDelivery.getCapabilities().interrupt
        )
          return abortForStopFallback(fence, capturedQuery);

        withdrawPendingOrdinaryMessagesForStop(fence);

        const waiter = {
          fence,
          resolve: (): void => undefined,
          superseded: false,
          terminalReceived: false,
        };
        const rootTerminal = new Promise<void>((resolve) => {
          waiter.resolve = resolve;
        });
        stopTerminalWaiters.push(waiter);
        steerContinuation.release();
        const stopsRunningTurn = fence.turnId !== undefined;

        try {
          const remainingMs = deadlineAtMs - Date.now();
          if (remainingMs <= 0)
            return abortForStopFallback(fence, capturedQuery, waiter);

          try {
            await withDeliveryDeadline(
              Promise.all([
                inputDelivery.sweep(remainingMs),
                stopsRunningTurn ? rootTerminal : undefined,
              ]).then((): void => undefined),
              remainingMs,
            );
          } catch {
            return abortForStopFallback(fence, capturedQuery, waiter);
          }

          if (
            waiter.superseded ||
            activeProcessOwner !== fence.processOwner ||
            capturedQuery !== queryRef ||
            !ownsSession()
          )
            return { outcome: 'interrupted', fence };

          if (!stopsRunningTurn) return { outcome: 'interrupted', fence };
          if (!waiter.terminalReceived)
            return abortForStopFallback(fence, capturedQuery);
          managedDelegation?.retireTurn();
          return { outcome: 'interrupted', fence };
        } finally {
          const waiterIndex = stopTerminalWaiters.indexOf(waiter);
          if (waiterIndex >= 0) stopTerminalWaiters.splice(waiterIndex, 1);
        }
      })();

      stopOperations.push({ fence, promise: operation });
      const removeOperation = (): void => {
        const index = stopOperations.findIndex(
          (item) => item.promise === operation,
        );
        if (index >= 0) stopOperations.splice(index, 1);
      };
      void operation.then(removeOperation, removeOperation);
      return operation;
    };

    const runPromise = Promise.resolve().then(async () => {
      if (managedDelegationEnabled(sessionOpts)) {
        managedDelegation = await createManagedDelegationSession({
          harness: 'claude',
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
                '[claude-session] Delegation transcript delivery failed',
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
            approvalMode: currentApprovalMode,
            planMode: currentPlanMode,
          }),
          currentTurn: () => runningTurn?.id,
          currentMessage: getManagedCurrentMessage,
        });
      }
      await this._runQuery(
        sessionOpts,
        abortController,
        messageQueue,
        (resolver) => {
          waitingForMessage = resolver;
        },
        (message) => {
          if (!message.steering || turnCalls.signal.aborted) {
            turnCalls.abort();
            turnCalls = new AbortController();
          }
          if (!message.steering) {
            activeTurn = message;
            lastCreditsFailureTurn = undefined;
            lastClaudeRejectedResetsAt = undefined;
            getAttentionTracker().clear(
              opts.projectId,
              opts.worktreeId,
              opts.chatId,
            );
          }
          if (pendingTurn === message) {
            pendingTurn = messageQueue[0];
          }
        },
        (message, startSkillUsage, deliveryUuid) => {
          if (currentGatewayRoute && !message.steering) {
            gatewayTurns ??= new ClaudeGatewayTurnTracker(
              key,
              getCodexGatewayProxyService(),
            );
            gatewayTurns.start(
              message,
              deliveryUuid,
              currentGatewayRoute,
              runningTurn !== undefined || pendingWakeCause !== undefined,
            );
          } else if (message.steering) {
            gatewayTurns?.markUncertain();
          }
          lastDispatchedMessage = message;
          if (message.userMessageId !== undefined)
            latestDispatchedUserMessageId = message.userMessageId;
          if (!message.steering && message.userMessageId !== undefined)
            for (const uuid of [deliveryUuid, message.submissionId])
              if (uuid) deliveredMessageIds.set(uuid, message.userMessageId);
          while (deliveredMessageIds.size > CLAUDE_PICKED_MESSAGE_LIMIT) {
            const oldest = deliveredMessageIds.keys().next();
            if (oldest.done) break;
            deliveredMessageIds.delete(oldest.value);
          }
          if (lifecycleTracker) {
            const submissionId = message.submissionId ?? deliveryUuid;
            if (submissionId) {
              const kind: 'ordinary' | 'steer' = message.steering
                ? 'steer'
                : 'ordinary';
              const yielded = {
                submissionId,
                ...(message.userMessageId
                  ? { userMessageId: message.userMessageId }
                  : {}),
                kind,
              };
              if (deliveryUuid)
                lifecycleTracker.registerYielded(deliveryUuid, yielded);
              if (message.submissionId && message.submissionId !== deliveryUuid)
                lifecycleTracker.registerYielded(message.submissionId, yielded);
            }
          }
          if (!message.steering) {
            if (!hasStartedRunningTurn) lastCreditsFailureOwner = undefined;
            const picked = { message, startSkillUsage, deliveryUuid };
            pendingOrdinaryMessages.delete(message);
            if (lifecycleTracker) {
              const submissionId = message.submissionId ?? deliveryUuid;
              if (submissionId) {
                pickedOrdinaryMessages.delete(submissionId);
                pickedOrdinaryMessages.set(submissionId, picked);
                while (
                  pickedOrdinaryMessages.size > CLAUDE_PICKED_MESSAGE_LIMIT
                ) {
                  const oldest = pickedOrdinaryMessages.keys().next();
                  if (oldest.done) break;
                  pickedOrdinaryMessages.delete(oldest.value);
                }
              }
            } else legacyPickedOrdinaryMessages.push(picked);
          }
        },
        (data) => {
          contractGuard.observe(data, isClaudeRootTerminalEvent(data));
          return receiveEvent(data);
        },
        ensureRunningTurnForToolCall,
        fenceSteeringForTerminal,
        (effect) => {
          runningTurnStartEffect = effect;
        },
        (message) => {
          if (stoppedOrdinaryMessages.has(message)) return false;
          if (!message.steering) {
            pendingOrdinaryMessages.delete(message);
            return true;
          }
          if (message.submissionId === undefined) return false;
          if (message.canHandoff && !message.canHandoff()) {
            inputDelivery.refuseBeforeHandoff(
              message.submissionId,
              'The named turn or its settings changed before handoff',
              'steering-unavailable',
            );
            return false;
          }
          return inputDelivery.claimYield(message.submissionId);
        },
        (receipt) => {
          if (
            receipt === undefined ||
            activeTurn === receipt.eventTurn ||
            (receipt.eventTurn === undefined &&
              receipt.runningTurn?.origin === 'autonomous')
          )
            activeTurn = undefined;
        },
        (receipt) => {
          if (
            ownsSession() &&
            (!runningTurn || runningTurn === receipt.runningTurn)
          )
            ownedKey.markTurnIdle();
        },
        () => activeTurn ?? pendingTurn,
        () =>
          !destroyRequested ||
          activeTurn !== undefined ||
          pendingTurn !== undefined,
        (q) => {
          if (queryRef !== q) {
            liveFallbackModel = undefined;
            reappliedFallbackModel = undefined;
            activeProcessOwner = Symbol('native-claude-process');
            nativeSessionStateObserved = false;
            lastResultFallbackStateTurnId = undefined;
            eventTasks?.resetLiveTasks();
            contractGuard.processRestarted();
          }
          queryRef = q;
          inputDelivery.setQuery(q);
          currentPlanMode = planModeEnabled;
          if (ownsSession()) queryRefs.set(key, q);
        },
        () => rtkEnabled,
        () => currentApprovalMode,
        () => planModeEnabled,
        (routed, hostedAiCreditsRouted, nativeAuthFallback, gatewayRoute) => {
          currentAiCreditsRouted = routed;
          currentHostedAiCreditsRouted = hostedAiCreditsRouted;
          currentNativeAuthFallback = nativeAuthFallback;
          currentGatewayRoute = gatewayRoute;
        },
        emitEvent,
        skillUsage,
        spawnHostedProcess,
        key,
        ownedKey,
        interfacePort,
        (a) => {
          approvalSessionRef = a;
        },
        managedDelegation,
        detachManagedDelegation,
        ownsSession,
        firstPrompt,
        readLedgerSettings,
        (connectionId) => {
          accountProxyConnectionId = connectionId;
        },
        () => turnCalls.signal,
        steerContinuation,
        () => latestDispatchedUserMessageId,
        reapplySelectedModelAfterFallback,
      );
    });
    void runPromise.then(
      () => {
        queryLoopExited = true;
        settleTerminalWaiters();
        disposeSkillUsage();
        inputDelivery.dispose('session-ended');
        reapHostedProcesses();
        clearRunningTurn();
        runningTurnStartEffect = undefined;
        releaseLifecycleProducer();
        if (ownsSession()) sessionOwners.delete(key);
      },
      (error: unknown) => {
        queryLoopExited = true;
        settleTerminalWaiters();
        disposeSkillUsage();
        inputDelivery.dispose('session-ended');
        reapHostedProcesses();
        if (!ownsSession()) return;
        ownedKey.markTurnIdle();
        logMainProcessWarn('[claude-session] Managed session failed', error);
        void Promise.resolve(
          emitEvent(
            {
              type: 'error',
              error:
                'The managed session could not start or finish its owned cleanup.',
              ...turnEndStateStamp('managed_session_failed'),
            },
            { kind: 'no-live-session' },
          ),
        )
          .catch((deliveryError: unknown) =>
            logMainProcessWarn(
              '[claude-session] Failed to report managed session failure',
              deliveryError,
            ),
          )
          .finally(() => {
            clearRunningTurn();
            runningTurnStartEffect = undefined;
            releaseLifecycleProducer();
            if (ownsSession()) sessionOwners.delete(key);
          });
        ownedKey.release();
        if (ownsSession()) sessionOwners.delete(key);
      },
    );

    const session: AgentSession = {
      sendMessage,
      getSteeringCapabilities: () => {
        const caps = inputDelivery.getCapabilities();
        return {
          ...caps,
          steer:
            caps.steer &&
            runningTurn !== undefined &&
            !runningTurnTerminalReceived,
        };
      },
      getSteeringWorkingDirectory: () => opts.cwd,
      getTypedSteerAppliedSettings(turnId) {
        const turn = runningTurn;
        if (
          turn?.origin !== 'user' ||
          turn.userMessageId !== turnId ||
          runningTurnTerminalReceived ||
          typedSteerDispatch?.userMessageId !== turnId ||
          typedSteerDispatch.model !== currentModel
        )
          return undefined;
        return {
          provider: 'claude',
          thinkingLevel: currentThinkingLevel,
          aiCreditsRouted:
            currentAiCreditsRouted || currentHostedAiCreditsRouted,
        };
      },
      getSteeringTarget() {
        if (currentProviderSessionId === undefined) return undefined;
        return { sessionId: currentProviderSessionId };
      },
      hasPendingSteeringInput: () => inputDelivery.hasPending(),
      submitSteeringInput(text, attemptId, userMessageId, target, handoff) {
        void target;
        if (abortController.signal.aborted)
          return Promise.resolve({
            kind: 'rejected',
            attemptId,
            reason: 'No active turn to steer',
            refusal: chatInputRefusal('no-active-turn'),
          });
        const turn = runningTurn;
        if (
          !turn ||
          runningTurnTerminalReceived ||
          (handoff && handoff.expectedTurnId !== turn.userMessageId)
        )
          return Promise.resolve({
            kind: 'rejected',
            attemptId,
            reason: 'No active turn to steer',
            fallback: 'ordinary',
            refusal: chatInputRefusal('no-active-turn'),
          });
        const query = queryRef;
        const submitted = inputDelivery.submit(
          text,
          attemptId,
          userMessageId,
          () => {
            const message: QueuedClaudeMessage = {
              text,
              submissionId: attemptId as UUID,
              userMessageId,
              steering: true,
              ...(handoff
                ? {
                    canHandoff: () =>
                      ownsSession() &&
                      !abortController.signal.aborted &&
                      queryRef === query &&
                      runningTurn?.id === turn.id &&
                      runningTurn.userMessageId === handoff.expectedTurnId &&
                      !runningTurnTerminalReceived &&
                      handoff.canHandoff(),
                  }
                : {}),
            };
            if (waitingForMessage) {
              const resolve = waitingForMessage;
              waitingForMessage = null;
              resolve(message);
            } else messageQueue.push(message);
          },
          {
            pendingOnDeadline: true,
            refuseBeforeHandoffOnDeadline: handoff !== undefined,
          },
        );
        if (handoff && providerType === 'claude')
          void submitted.then((result) => {
            if (
              result.kind !== 'accepted' ||
              !ownsSession() ||
              abortController.signal.aborted ||
              query === null ||
              queryRef !== query ||
              runningTurn?.id !== turn.id ||
              runningTurnTerminalReceived ||
              !inputDelivery.admittedUnstarted().includes(attemptId) ||
              !steerContinuation.claimInterrupt(attemptId)
            )
              return;
            query.interrupt().catch((error: unknown): void => {
              steerContinuation.interruptFailed();
              logMainProcessWarn(
                '[claude-session] Could not interrupt the reply for a steer:',
                error,
              );
            });
          });
        return submitted;
      },
      withdrawSteeringInput: (attemptId) => inputDelivery.withdraw(attemptId),
      async interruptWithPendingSweep() {
        steerContinuation.release();
        approvalSessionRef?.invalidatePending?.();
        endTurnCalls();
        let settle = (): void => undefined;
        const terminal = new Promise<void>((resolve) => {
          settle = resolve;
        });
        if (
          !queryLoopExited &&
          (runningTurn || pendingTerminalAdmissions.size > 0)
        )
          terminalWaiters.add(settle);
        else settle();
        try {
          await inputDelivery.sweep();
          await withDeliveryDeadline(terminal);
        } finally {
          terminalWaiters.delete(settle);
        }
      },
      getProviderSessionId(): string | undefined {
        return currentProviderSessionId;
      },
      isDisposed(): boolean {
        return (
          destroyRequested || abortController.signal.aborted || queryLoopExited
        );
      },
      async cancel() {
        steerContinuation.release();
        approvalSessionRef?.invalidatePending?.();
        endTurnCalls();
        try {
          if (inputDelivery.hasPending()) await inputDelivery.sweep();
        } finally {
          disposeSkillUsage();
          inputDelivery.dispose();
          abortController.abort();
          detachManagedDelegation();
        }
      },
      destroy() {
        if (destroyRequested) return runPromise;
        steerContinuation.release();
        destroyRequested = true;
        if (ownsSession()) notifySteeringEligibilityChanged(key);
        abortController.abort();
        endTurnCalls();
        ownedKey.release();
        if (waitingForMessage) {
          waitingForMessage(undefined);
          waitingForMessage = null;
        }
        return runPromise;
      },
      setManagedDelegationMode(mode): void {
        if (mode !== undefined) managedDelegation?.updatePolicy(mode);
      },
      async setPlanMode(enabled: boolean) {
        planModeEnabled = enabled;
        if (!enabled) {
          trackedPlansBySession.delete(key);
        }
        if (enabled === currentPlanMode) return;
        if (!queryRef) return;
        if (
          !enabled &&
          currentApprovalMode === 'full-access' &&
          (opts.approvalMode ?? 'ask') !== 'full-access'
        ) {
          return;
        }
        await queryRef.setPermissionMode(
          claudePermissionModeFor(currentApprovalMode, enabled),
        );
        currentPlanMode = enabled;
      },
      async setApprovalMode(mode: ApprovalMode) {
        if (mode === currentApprovalMode) return;
        const previousMode = currentApprovalMode;
        currentApprovalMode = mode;
        approvalSessionRef?.setMode(mode);
        await ambientSecretModeChanged({
          projectId: opts.projectId,
          worktreeId: opts.worktreeId,
          chatId: opts.chatId,
        });
        if (!queryRef) return;
        if (
          mode === 'full-access' &&
          (opts.approvalMode ?? 'ask') !== 'full-access'
        ) {
          return;
        }
        try {
          await queryRef.setPermissionMode(
            claudePermissionModeFor(mode, planModeEnabled),
          );
        } catch (error) {
          currentApprovalMode = previousMode;
          approvalSessionRef?.setMode(previousMode);
          void ambientSecretModeChanged({
            projectId: opts.projectId,
            worktreeId: opts.worktreeId,
            chatId: opts.chatId,
          });
          throw error;
        }
      },
      setCodexProposalMode() {
        return Promise.resolve();
      },
      setRtkEnabled(enabled: boolean) {
        rtkEnabled = enabled;
        return Promise.resolve();
      },
      async setThinkingLevel(level: ThinkingLevel) {
        currentThinkingLevel = level;
        await applyCurrentThinkingFlagSettings();
      },
      async setModel(model: ChatModel) {
        currentModel = model;
        currentSelectedModel = model;
        await applyModelToQuery(model);
      },
    };

    const lifecycleRouteSession = session;

    if (this.providerType !== 'claude') {
      delete session.getSteeringCapabilities;
      delete session.getSteeringWorkingDirectory;
      delete session.getTypedSteerAppliedSettings;
      delete session.hasPendingSteeringInput;
      delete session.submitSteeringInput;
      delete session.withdrawSteeringInput;
      delete session.interruptWithPendingSweep;
    }

    if (nativeClaudeSession) {
      nativeClaudeStopControllers.set(session, {
        capture: captureFence,
        isCurrent: isFenceCurrent,
        interrupt: interruptForStop,
      });
    }

    registerSession(
      key,
      session,
      abortController,
      this.providerType,
      opts.model,
      opts.assistantMode ?? 'default',
      opts.toolProfileHash,
      codeGraphToolsAdvertised,
      opts.executionHarness,
    );

    return session;
  }

  private async _runQuery(
    opts: AgentSessionOptions,
    abortController: AbortController,
    messageQueue: QueuedClaudeMessage[],
    setWaiter: (
      resolver: ((msg: QueuedClaudeMessage | undefined) => void) | null,
    ) => void,
    setActiveTurn: (message: QueuedClaudeMessage) => void,
    onPromptDispatched: (
      message: QueuedClaudeMessage,
      startSkillUsage: (turnId: string) => void,
      deliveryUuid: string | undefined,
    ) => void,
    receiveEvent: (data: unknown) => ClaudeEventReceipt,
    ensureRunningTurnForToolCall: () => boolean,
    fenceSteeringForTerminal: (data: unknown) => void,
    setRunningTurnStartEffect: (effect: () => void) => void,
    canYieldMessage: (message: QueuedClaudeMessage) => boolean,
    clearActiveTurn: (receipt?: ClaudeEventReceipt) => void,
    markReceiptTurnIdle: (receipt: ClaudeEventReceipt) => void,
    getForegroundTurn: () => QueuedClaudeMessage | undefined,
    shouldEmitTerminalEvent: () => boolean,
    setQueryRef: (q: Query) => void,
    isRtkEnabled: () => boolean,
    getApprovalMode: () => ApprovalMode,
    isPlanModeEnabled: () => boolean,
    setAiCreditsRouted: (
      routed: boolean,
      hostedAiCreditsRouted: boolean,
      nativeAuthFallback: boolean,
      gatewayRoute: ClaudeGatewayRouteIdentity | undefined,
    ) => void,
    emitEvent: (
      data: unknown,
      terminalLiveness?: ChildToolLiveness,
      receipt?: ClaudeEventReceipt,
    ) => void | Promise<void>,
    skillUsage: SkillUsageTracker,
    spawnHostedProcess: (
      options: SpawnOptions,
      onStarted?: () => void,
    ) => SpawnedProcess,
    key: string,
    ownedKey: OwnedSessionKey,
    interfacePort: AgentInterfacePort,
    setApprovalSessionRef: (a: ApprovalSessionHandle) => void,
    managedDelegation: ManagedDelegationSession | undefined,
    detachManagedDelegation: () => void,
    ownsSession: () => boolean,
    firstPrompt: FirstPromptSignal,
    readLedgerSettings?: () => LedgerChatSettings,
    setAccountProxyConnectionId?: (connectionId: string | undefined) => void,
    turnSignal?: () => AbortSignal,
    steerContinuation?: ClaudeSteerContinuation,
    lastDispatchedUserMessageId?: () => string | undefined,
    beforeOrdinaryPrompt?: () => Promise<void>,
  ): Promise<void> {
    let terminalEmitted = false;
    let accountProxyConnectionId: string | undefined;
    let stopAccountProxySwitches: (() => void) | undefined;
    const ledger: { tools: LedgerChatToolsSession | null } = { tools: null };
    let terminalTurn: QueuedClaudeMessage | undefined;
    let suggestibleTurnUserMessageId: string | undefined;
    let planHandoff: { turn: QueuedClaudeMessage | undefined } | undefined;
    let lastRootAssistantContext:
      | {
          turn: QueuedClaudeMessage;
          endTokens: number;
        }
      | undefined;
    let codeGraphAvailableThisTurn = Boolean(
      buildCodeGraphAvailabilityPrompt(opts.projectId, opts.worktreeId, {
        liveAvailable: opts.codeGraphToolsAdvertised === true,
        toolsAdvertised: opts.codeGraphToolsAdvertised === true,
      }),
    );
    let codeGraphOrientationTurn: object = {};
    let codeGraphOrientationBlockedThisTurn = false;
    let codeGraphCustomSourceExtensionsThisTurn: readonly string[] | undefined;
    const resetCodeGraphTurnState = (): void => {
      codeGraphAvailableThisTurn = Boolean(
        buildCodeGraphAvailabilityPrompt(opts.projectId, opts.worktreeId, {
          liveAvailable: opts.codeGraphToolsAdvertised === true,
          toolsAdvertised: opts.codeGraphToolsAdvertised === true,
        }),
      );
      codeGraphOrientationTurn = {};
      codeGraphOrientationBlockedThisTurn = false;
      codeGraphCustomSourceExtensionsThisTurn = undefined;
    };
    setRunningTurnStartEffect(resetCodeGraphTurnState);
    const invocationProvider = this.providerType;
    let approvalSession: ApprovalSessionHandle | undefined;
    let ambientSecrets: ClaudeAmbientSecretEnv | null = null;
    let closeClaudeModSurface: (() => void) | undefined;
    try {
      ownedKey.recordSessionEvent({
        type: 'phase',
        phase: 'claude.prepare_invocation',
      });
      const stopPrepareTimer = createSessionPhaseTimer(
        key,
        'claude.prepare_invocation',
      );
      const invocation = await this.prepareInvocationImpl(
        opts.model,
        'session-start',
      ).finally(stopPrepareTimer);
      ownedKey.recordSessionEvent({
        type: 'phase',
        phase: 'claude.prepare_invocation.complete',
      });

      let sdkPlugins: { type: 'local'; path: string }[] = [];
      let resolvedMcpServers: Record<string, McpServerConfig> = {};
      const pluginContext = await resolveEffectiveChatPluginContext(
        opts.pluginSelections,
        opts,
        opts.applyGlobalPluginDefaults,
      );
      const effectiveSelections = pluginContext.selections;
      const settingSources = ['user', 'project', 'local'] as const;
      const claudeModAdmissionEnvironment = {
        environment: { runtime: 'agent' as const, workspaceId: opts.projectId },
        ...(opts.sdkSessionId ? { sessionId: opts.sdkSessionId } : {}),
        ...(invocation.envOverride?.CLAUDE_CONFIG_DIR !== undefined
          ? { claudeConfigDir: invocation.envOverride.CLAUDE_CONFIG_DIR }
          : {}),
      };
      const claudeModAdmissionContext = await resolveClaudeModAdmissionContext({
        cwd: opts.cwd,
        settingSources,
        ...claudeModAdmissionEnvironment,
      });
      let claudeProviderSessionId = opts.sdkSessionId;
      const claudeModSurface = new ClaudeModSurfaceBridge(
        {
          projectId: opts.projectId,
          worktreeId: opts.worktreeId,
          chatId: opts.chatId,
        },
        claudeModAdmissionContext?.enabled === true,
        (request) => queryResult.request(request),
        (host) => queryResult.setUiHost(host),
        lastDispatchedUserMessageId,
      );
      closeClaudeModSurface = (): void => claudeModSurface.close();
      let claudeModHotReloadAcceptedEpoch: number | undefined;
      const earlyClaudeToolUseIds = new Set<string>();
      let emitEarlyClaudeEvent:
        | ((data: Record<string, unknown>) => void)
        | undefined;
      const recordClaudeSessionModConsent = (): void => {
        const claudeConfigDir = claudeModAdmissionContext?.claudeConfigDir;
        const sessionId = claudeProviderSessionId;
        const acceptedEpoch = claudeModHotReloadAcceptedEpoch;
        if (acceptedEpoch === undefined || !claudeConfigDir || !sessionId) {
          return;
        }
        if (currentClaudeModConsentEpoch() !== acceptedEpoch) {
          claudeModHotReloadAcceptedEpoch = undefined;
          return;
        }
        void admitClaudeSessionMods(
          claudeConfigDir,
          sessionId,
          acceptedEpoch,
        ).catch((error: unknown) => {
          logMainProcessWarn(
            `Could not record consent for the Mods Claude wrote: ${String(error)}`,
          );
        });
      };
      let claudeModAdmission: Awaited<
        ReturnType<typeof resolvePlugins>
      >['claudeModAdmission'];
      const claudeMaxTurns =
        invocation.providerType === 'claude'
          ? normalizeClaudeMaxTurns(
              (pluginContext.preferences ?? (await readLatestPreferencesFile()))
                .claudeMaxTurns,
            )
          : 200;

      const launchFailureEvent = (error: unknown): Record<string, unknown> => ({
        type: 'error',
        error: error instanceof Error ? error.message : String(error),
        ...turnEndStateStamp(claudeQueryFailureState(error)),
      });
      const loadPlugins = async (): Promise<void> => {
        if (
          !hasAnySelections(effectiveSelections) &&
          !opts.packageOverlay &&
          claudeModAdmissionContext === undefined
        )
          return;
        try {
          ownedKey.recordSessionEvent({
            type: 'phase',
            phase: 'claude.resolve_plugins',
          });
          const stopPluginTimer = createSessionPhaseTimer(
            key,
            'claude.resolve_plugins',
          );
          const resolved = await resolvePlugins(
            effectiveSelections,
            opts.projectId,
            opts.worktreeId,
            opts.chatId,
            {
              purpose: 'claude-session',
              cwd: opts.cwd,
              settingSources,
              claudeModAdmissionContext,
              installExternalPlugins: true,
              enableHttpMcpProxy: true,
              mcpHttpProxyService: getMcpHttpProxyService(),
              sessionId: key,
              ...(opts.packageOverlay
                ? { packageOverlay: opts.packageOverlay }
                : {}),
              ...unattendedPluginOptions(opts),
              chatSelections: opts.pluginSelections,
              pluginDefaults: {
                defaultsUnread: pluginContext.defaultsUnread,
                untouchedAppPlugins: pluginContext.untouchedAppPlugins,
              },
              ...(pluginContext.preferences
                ? { preferences: pluginContext.preferences }
                : {}),
            },
          ).finally(stopPluginTimer);
          sdkPlugins = resolved.sdkPlugins;
          claudeModAdmission = resolved.claudeModAdmission;
          resolvedMcpServers = resolved.mcpServers as Record<
            string,
            McpServerConfig
          >;
          for (const w of resolved.warnings) {
            // eslint-disable-next-line no-console
            console.warn('[plugin-resolver]', w);
          }
          ownedKey.recordSessionEvent({
            type: 'phase',
            phase: 'claude.resolve_plugins.complete',
          });
        } catch (err) {
          if (err instanceof ChatPluginsUncheckedError) throw err;
          // eslint-disable-next-line no-console
          console.error('[plugin-resolver] Failed to resolve plugins:', err);
          if (claudeModAdmissionContext) {
            sdkPlugins = [];
            const ambientOnly = await resolveClaudeModAdmissionLaunch({
              cwd: opts.cwd,
              settingSources,
              ...claudeModAdmissionEnvironment,
            });
            claudeModAdmission = ambientOnly
              ? {
                  ...(ambientOnly.settings
                    ? { settings: ambientOnly.settings }
                    : {}),
                  skippedMods: ambientOnly.skippedMods,
                }
              : undefined;
          }
        }
      };
      const loaded = await resolveRoutingForQueuedPrompt(loadPlugins, {
        abort: PLUGINS_REFUSED,
        emit: (data) => emitEvent(data),
        firstPrompt,
        failureEvent: launchFailureEvent,
      });
      if (loaded === PRE_SPAWN_SESSION_CLOSED || loaded === PLUGINS_REFUSED)
        return;
      replaceClaudeModAdmissionSessionRecords(
        key,
        claudeModAdmission?.skippedMods ?? [],
      );

      let pendingForkToolResults =
        opts.sdkSessionId &&
        opts.claudeForkSession &&
        isClaudeChainUuid(opts.claudeForkResumeAt) &&
        opts.claudeForkToolResults?.length
          ? opts.claudeForkToolResults
          : undefined;
      type ClaudePromptContent =
        | string
        | Array<
            | { type: 'tool_result'; tool_use_id: string; content: string }
            | { type: 'text'; text: string }
          >;
      interface ClaudePromptMessage {
        type: 'user';
        message: { role: 'user'; content: ClaudePromptContent };
        parent_tool_use_id: null;
        session_id: string;
        uuid?: UUID;
      }
      const stagedHandoffs = new WeakMap<ClaudePromptMessage, () => boolean>();
      let historyRecoveryPending = opts.nativeHistory !== undefined;
      const promptInput =
        (async function* (): AsyncGenerator<ClaudePromptMessage> {
          while (!abortController.signal.aborted) {
            let queuedMessage: QueuedClaudeMessage | undefined;

            if (messageQueue.length > 0) {
              queuedMessage = messageQueue.shift();
            } else {
              queuedMessage = await new Promise<
                QueuedClaudeMessage | undefined
              >((resolve) => {
                setWaiter(resolve);
              });
            }

            if (queuedMessage === undefined) {
              return;
            }

            const inventory = parseLeadingInvocationToken(queuedMessage.text)
              ? await loadCachedInventory(invocationProvider).catch(() => null)
              : null;
            if (abortController.signal.aborted) return;
            const normalizedText = inventory
              ? normalizeInvocationToken(
                  queuedMessage.text,
                  inventory.entries.filter(
                    (entry) => entry.provider === invocationProvider,
                  ),
                )
              : queuedMessage.text;

            const isTypedSteer = queuedMessage.canHandoff !== undefined;
            if (!isTypedSteer && !canYieldMessage(queuedMessage)) continue;
            setActiveTurn(queuedMessage);
            let skillUsageStarted = false;
            const startSkillUsage = (turnId: string): void => {
              if (queuedMessage.steering || skillUsageStarted) return;
              skillUsageStarted = true;
              const turn = skillUsage.startTurn(
                turnId,
                queuedMessage.countsTowardSkillUsage === true,
              );
              skillUsage.observeInvocation(
                turn,
                queuedMessage.text,
                inventory?.entries.filter(
                  (entry) => entry.provider === invocationProvider,
                ) ?? [],
              );
            };
            const deliveryUuid = queuedMessage.steering
              ? queuedMessage.submissionId
              : (managedDelegation?.parent.nativeMessageUuid(
                  queuedMessage.userMessageId,
                ) ?? queuedMessage.submissionId);
            const ledgerHint =
              ledger.tools !== null && !queuedMessage.steering
                ? await ledger.tools.assignmentHint()
                : undefined;
            let recoveredHistory: string | undefined;
            if (historyRecoveryPending && !queuedMessage.steering) {
              historyRecoveryPending = false;
              recoveredHistory = await opts.nativeHistory?.recoverHistory(
                queuedMessage.userMessageId,
              );
              if (abortController.signal.aborted) return;
            }
            const turnText = [recoveredHistory, ledgerHint, normalizedText]
              .filter((part): part is string => Boolean(part))
              .join('\n\n');
            if (!queuedMessage.steering && beforeOrdinaryPrompt) {
              await beforeOrdinaryPrompt();
              if (abortController.signal.aborted) return;
            }
            if (!isTypedSteer)
              onPromptDispatched(queuedMessage, startSkillUsage, deliveryUuid);
            if (!queuedMessage.steering)
              ownedKey.markTurnActive(queuedMessage.userMessageId);
            const promptText =
              managedDelegation?.applyPolicyGuidance(turnText) ?? turnText;
            const forkToolResults = isTypedSteer
              ? undefined
              : pendingForkToolResults;
            if (!isTypedSteer) pendingForkToolResults = undefined;
            const prompt: ClaudePromptMessage = {
              type: 'user' as const,
              message: {
                role: 'user' as const,
                content: forkToolResults
                  ? [
                      ...forkToolResults.map((result) => ({
                        type: 'tool_result' as const,
                        tool_use_id: result.toolUseId,
                        content: result.content,
                      })),
                      { type: 'text' as const, text: promptText },
                    ]
                  : promptText,
              },
              parent_tool_use_id: null,
              session_id: key,
              ...(deliveryUuid ? { uuid: deliveryUuid } : {}),
            };
            if (isTypedSteer) {
              const stagedMessage = queuedMessage;
              let claimed = false;
              stagedHandoffs.set(prompt, () => {
                if (claimed) return false;
                claimed = true;
                if (!canYieldMessage(stagedMessage)) return false;
                onPromptDispatched(
                  stagedMessage,
                  startSkillUsage,
                  deliveryUuid,
                );
                return true;
              });
            }
            yield prompt;
          }
        })();

      const bufferedPrompts: ClaudePromptMessage[] = [];
      let replayBufferedPrompts = false;
      let pendingPromptNext:
        | Promise<IteratorResult<ClaudePromptMessage>>
        | undefined;
      const nextSharedPrompt = (): Promise<
        IteratorResult<ClaudePromptMessage>
      > => {
        if (pendingPromptNext) return pendingPromptNext;
        const next = promptInput.next();
        const tracked = next.finally(() => {
          if (pendingPromptNext === tracked) pendingPromptNext = undefined;
        });
        pendingPromptNext = tracked;
        return tracked;
      };
      let currentPromptAttempt = 0;
      const nextPromptAttempt = (
        promptAttempt: number,
      ): AsyncGenerator<ClaudePromptMessage> =>
        (async function* (): AsyncGenerator<ClaudePromptMessage> {
          if (replayBufferedPrompts) {
            replayBufferedPrompts = false;
            const promptsToReplay = bufferedPrompts.splice(0);
            for (const prompt of promptsToReplay) {
              if (lostSessionRestarted) {
                yield prompt;
                continue;
              }
              const content = prompt.message.content;
              yield typeof content === 'string'
                ? prompt
                : {
                    ...prompt,
                    message: {
                      ...prompt.message,
                      content: content
                        .flatMap((block) =>
                          block.type === 'text' ? [block.text] : [],
                        )
                        .join('\n\n'),
                    },
                  };
            }
          }
          for (;;) {
            const next = await nextSharedPrompt();
            if (next.done === true) return;
            const claimHandoff = stagedHandoffs.get(next.value);
            if (claimHandoff) {
              if (promptAttempt !== currentPromptAttempt) return;
              if (!claimHandoff()) continue;
            } else if (
              (forkResumePointRequested &&
                !forkResumePointAccepted &&
                !forkResumePointRejected) ||
              canRestartLostSession()
            ) {
              bufferedPrompts.push(next.value);
            }
            yield next.value;
          }
        })();
      const forkResumePointRequested = Boolean(
        opts.sdkSessionId &&
        opts.claudeForkSession &&
        isClaudeChainUuid(opts.claudeForkResumeAt),
      );
      let forkResumePointRejected = Boolean(
        opts.sdkSessionId &&
        opts.claudeForkSession &&
        opts.claudeForkResumeAt !== undefined &&
        !isClaudeChainUuid(opts.claudeForkResumeAt),
      );
      let forkResumePointAccepted = false;
      const lostSessionRestartAllowed = Boolean(
        opts.claudeRestartLostSession &&
        opts.sdkSessionId &&
        !opts.nativeHistory &&
        !opts.claudeForkSession,
      );
      let lostSessionRestarted = false;
      let lostSessionResumed = false;
      let lostSessionRetryPending = false;
      const canRestartLostSession = (): boolean =>
        lostSessionRestartAllowed &&
        !lostSessionRestarted &&
        !lostSessionResumed;

      const chatTurn = opts.assistantMode !== 'pipeline-editor';
      const useHttpCanopyMcp =
        opts.assistantMode === 'app-advisor'
          ? Boolean(opts.appAdvisorRuntime)
          : opts.assistantMode === 'pipeline-editor'
            ? Boolean(opts.pipelineEditorRuntime)
            : true;
      const canopyMcpServers: Record<string, McpServerConfig> = {};
      const sessionMcpServers = new ClaudeSessionMcpServers(() => [
        ...Object.keys(resolvedMcpServers),
        ...Object.keys(canopyMcpServers),
      ]);
      let mcpStatusQuery: Query | undefined;
      if (opts.assistantMode === 'app-advisor' && opts.appAdvisorRuntime) {
        const ledgerTarget: LedgerChatTarget = {
          projectId: opts.projectId,
          worktreeId: opts.worktreeId,
          chatId: opts.chatId,
          assistantMode: 'app-advisor',
        };
        ledger.tools =
          readLedgerSettings && mayExposeLedgerTools(ledgerTarget)
            ? await openLedgerChatTools({
                target: ledgerTarget,
                harness: 'claude',
                toolNames: getAppAdvisorLedgerToolNames('claude'),
                readSettings: readLedgerSettings,
              })
            : null;
        managedDelegation?.setLedgerTools(ledger.tools ?? undefined);
        const authToken = randomBytes(32).toString('base64url');
        const proxyService = getMcpHttpProxyService();
        await proxyService.registerCanopyWorktreeSessionRoute({
          get turnSignal(): AbortSignal | undefined {
            return turnSignal?.();
          },
          sessionKey: key,
          projectId: opts.projectId,
          worktreeId: opts.worktreeId,
          chatId: opts.chatId,
          chatTurn,
          interfaceTools: opts.interfaceTools ?? [],
          assistantMode: 'app-advisor',
          cwd: opts.cwd,
          ...(opts.selectedRepoId ? { repoId: opts.selectedRepoId } : {}),
          sdkSessionId: opts.sdkSessionId ?? key,
          providerType: opts.providerType ?? 'claude',
          pluginSelections: opts.pluginSelections,
          deferredToolsAllowed: opts.deferredToolsAllowed !== false,
          authToken,
          createdAt: Date.now(),
          hookHandler: () => undefined,
          appAdvisorRuntime: opts.appAdvisorRuntime,
          ...(ledger.tools ? { ledgerTools: ledger.tools } : {}),
          ...(opts.appAdvisorMemoryTools === true
            ? {
                appAdvisorMemoryTools: {
                  provider: opts.providerType ?? 'claude',
                },
              }
            : {}),
          ...(opts.appAdvisorDecisionTool === true
            ? { appAdvisorDecisionTool: true }
            : {}),
          ...(opts.appAdvisorWorkTools === true
            ? { appAdvisorWorkTools: true }
            : {}),
        });
        const mainUrl = proxyService.getCanopyWorktreeMcpUrl(key);
        const uiUrl = proxyService.getCanopyWorktreeUiMcpUrl(key);
        const headers = { Authorization: `Bearer ${authToken}` };
        canopyMcpServers[`${BRAND.tools.namespace}_app_advisor`] = {
          type: 'http',
          url: mainUrl,
          headers,
          timeout: CANOPY_MCP_TOOL_TIMEOUT_MS,
          alwaysLoad: true,
        };
        canopyMcpServers[`${BRAND.tools.namespace}_ui`] = {
          type: 'http',
          url: uiUrl,
          headers,
          timeout: ASK_USER_HTTP_TIMEOUT_MS,
          alwaysLoad: true,
        };
      } else if (
        opts.assistantMode === 'pipeline-editor' &&
        opts.pipelineEditorRuntime
      ) {
        const authToken = randomBytes(32).toString('base64url');
        const proxyService = getMcpHttpProxyService();
        await proxyService.registerCanopyWorktreeSessionRoute({
          get turnSignal(): AbortSignal | undefined {
            return turnSignal?.();
          },
          sessionKey: key,
          projectId: opts.projectId,
          worktreeId: opts.worktreeId,
          chatId: opts.chatId,
          chatTurn,
          interfaceTools: opts.interfaceTools ?? [],
          assistantMode: 'pipeline-editor',
          cwd: opts.cwd,
          ...(opts.selectedRepoId ? { repoId: opts.selectedRepoId } : {}),
          sdkSessionId: opts.sdkSessionId ?? key,
          providerType: opts.providerType ?? 'claude',
          pluginSelections: opts.pluginSelections,
          deferredToolsAllowed: opts.deferredToolsAllowed !== false,
          authToken,
          createdAt: Date.now(),
          hookHandler: () => undefined,
          pipelineEditorRuntime: opts.pipelineEditorRuntime,
        });
        const mainUrl = proxyService.getCanopyWorktreeMcpUrl(key);
        const uiUrl = proxyService.getCanopyWorktreeUiMcpUrl(key);
        const headers = { Authorization: `Bearer ${authToken}` };
        canopyMcpServers[`${BRAND.tools.namespace}_pipeline_editor`] = {
          type: 'http',
          url: mainUrl,
          headers,
          timeout: CANOPY_MCP_TOOL_TIMEOUT_MS,
          alwaysLoad: true,
        };
        canopyMcpServers[`${BRAND.tools.namespace}_ui`] = {
          type: 'http',
          url: uiUrl,
          headers,
          timeout: ASK_USER_HTTP_TIMEOUT_MS,
          alwaysLoad: true,
        };
      } else if (useHttpCanopyMcp) {
        const ledgerTarget: LedgerChatTarget = {
          projectId: opts.projectId,
          worktreeId: opts.worktreeId,
          chatId: opts.chatId,
          assistantMode: opts.assistantMode,
        };
        ledger.tools =
          readLedgerSettings && mayExposeLedgerTools(ledgerTarget)
            ? await openLedgerChatTools({
                target: ledgerTarget,
                harness: 'claude',
                readSettings: readLedgerSettings,
                ...(opts.selectedRepoId
                  ? { selectedRepoId: opts.selectedRepoId }
                  : {}),
              })
            : null;
        managedDelegation?.setLedgerTools(ledger.tools ?? undefined);
        const authToken = randomBytes(32).toString('base64url');
        const proxyService = getMcpHttpProxyService();
        await proxyService.registerCanopyWorktreeSessionRoute({
          get turnSignal(): AbortSignal | undefined {
            return turnSignal?.();
          },
          sessionKey: key,
          projectId: opts.projectId,
          worktreeId: opts.worktreeId,
          chatId: opts.chatId,
          chatTurn,
          interfaceTools: opts.interfaceTools ?? [],
          assistantMode: 'default',
          toolSurface: isCoworkWorkspace(opts.projectId)
            ? 'native-sdk-standalone'
            : 'native-sdk',
          ...artifactRepublishRuntimeFields(opts),
          ...((opts.providerType ?? 'claude') === 'claude' &&
          opts.executionContext === undefined
            ? { secretRequests: true, getApprovalMode }
            : {}),
          cwd: opts.cwd,
          ...(opts.selectedRepoId ? { repoId: opts.selectedRepoId } : {}),
          sdkSessionId: opts.sdkSessionId ?? key,
          providerType: opts.providerType ?? 'claude',
          pluginSelections: opts.pluginSelections,
          deferredToolsAllowed: opts.deferredToolsAllowed !== false,
          authToken,
          createdAt: Date.now(),
          hookHandler: () => undefined,
          codeGraphToolsAdvertised:
            opts.codeGraphToolsAdvertised ??
            isCodeGraphAvailableForWorkspace(opts.projectId),
          ...(ledger.tools ? { ledgerTools: ledger.tools } : {}),
          ...(opts.model ? { model: opts.model } : {}),
          onAwaitingUser: () => ownedKey.markTurnAwaitingUser(),
          ...(managedDelegation
            ? {
                managedDelegation: {
                  tools: managedDelegation.mcpTools,
                  invoke: async (
                    name: string,
                    input: unknown,
                  ): Promise<{ text: string; isError: boolean }> => {
                    const result = await managedDelegation.parent.invokeClaude(
                      name,
                      input,
                    );
                    return {
                      text: JSON.stringify(result),
                      isError: !result.ok,
                    };
                  },
                },
              }
            : {}),
          autoArchiveAvailable: true,
        });
        const mainUrl = proxyService.getCanopyWorktreeMcpUrl(key);
        const uiUrl = proxyService.getCanopyWorktreeUiMcpUrl(key);
        const headers = { Authorization: `Bearer ${authToken}` };
        canopyMcpServers[BRAND.tools.namespace] = {
          type: 'http',
          url: mainUrl,
          headers,
          timeout: CANOPY_MCP_TOOL_TIMEOUT_MS,
          alwaysLoad: true,
        };
        canopyMcpServers[`${BRAND.tools.namespace}_ui`] = {
          type: 'http',
          url: uiUrl,
          headers,
          timeout: ASK_USER_HTTP_TIMEOUT_MS,
          alwaysLoad: true,
        };
      }

      const rtkBinaryPath = getBundledRtkBinaryPath();
      if (
        opts.requiredAccountProxyConnectionId &&
        (opts.providerType === 'ollama' ||
          isAiCreditsChosenOverAccountProxy(
            opts.aiCreditsRouting,
            opts.subscriptionBillingOverride,
          ) ||
          opts.accountProxyRouting === 'off')
      )
        throw new Error(
          'The account proxy connection for this continuation is unavailable.',
        );
      const accountProxyRoute =
        opts.providerType === 'ollama' ||
        isAiCreditsChosenOverAccountProxy(
          opts.aiCreditsRouting,
          opts.subscriptionBillingOverride,
        ) ||
        opts.accountProxyRouting === 'off'
          ? null
          : await resolveAccountProxySessionRoute({
              harness: 'claude',
              requiredConnectionId: opts.requiredAccountProxyConnectionId,
              signal: abortController.signal,
              model: opts.model,
              sessionId: key,
              resolveWorkOwner: () => resolveSessionWorkOwner(opts),
            });
      accountProxyConnectionId = accountProxyRoute?.accountKey.slice(
        'account-proxy:'.length,
      );
      setAccountProxyConnectionId?.(accountProxyConnectionId);
      recordSessionAccountProxyRoute(key, accountProxyRoute !== null);
      if (accountProxyRoute) {
        stopAccountProxySwitches = watchAccountProxySwitches(key, emitEvent);
      }
      const aiCreditsRouting = accountProxyRoute
        ? null
        : await resolveRoutingForQueuedPrompt(
            (emit) => resolveClaudeAiCreditsRouting(opts, emit, key),
            {
              abort: AI_CREDITS_BACKSTOP_ABORT,
              emit: (data) => emitEvent(data),
              firstPrompt,
              failureEvent: launchFailureEvent,
            },
          );
      if (aiCreditsRouting === PRE_SPAWN_SESSION_CLOSED) return;
      if (aiCreditsRouting === AI_CREDITS_BACKSTOP_ABORT) {
        const statusAdmission = emitAiCreditsRoutingStatus(
          emitEvent,
          'claude',
          false,
        );
        if (statusAdmission) await statusAdmission;
        return;
      }
      const aiCreditsRouted = aiCreditsRouting !== null;
      setAiCreditsRouted(
        aiCreditsRouted,
        aiCreditsRouting !== null &&
          aiCreditsRouting.organizationId === undefined,
        aiCreditsRouting?.nativeAuthFallback === true,
        aiCreditsRouting?.gatewayRoute,
      );
      const thinkingLevel = clampThinkingLevelForModel(
        opts.thinkingLevel ?? 'high',
        opts.model,
        'claude',
        aiCreditsRouted,
      );
      const thinkingOptions = buildClaudeThinkingOptions(thinkingLevel);
      const localMemoryEnabled = await readLocalMemoryEnabledPreference();
      const statusAdmission = emitAiCreditsRoutingStatus(
        emitEvent,
        'claude',
        aiCreditsRouting !== null,
        accountProxyRoute !== null,
      );
      if (statusAdmission) await statusAdmission;
      const routedSdkModel = aiCreditsRouting?.model ?? invocation.sdkModel;
      const enhancedEnv = getEnhancedEnv({
        environment: { runtime: 'agent', workspaceId: opts.projectId },
      });
      if (
        invocation.providerType === 'claude' &&
        opts.executionContext === undefined
      ) {
        ambientSecrets = await openClaudeAmbientSecretEnv({
          scope: {
            projectId: opts.projectId,
            worktreeId: opts.worktreeId,
            chatId: opts.chatId,
          },
          getApprovalMode,
          ...(enhancedEnv.CLAUDE_ENV_FILE
            ? { inheritedEnvFile: enhancedEnv.CLAUDE_ENV_FILE }
            : {}),
        });
      }
      const sdkEnv = {
        ...enhancedEnv,
        ...(invocation.envOverride ?? {}),
        ...(aiCreditsRouting?.env ?? {}),
        ...(accountProxyRoute?.env ?? {}),
        [brandEnvName('RTK_BINARY_PATH')]: rtkBinaryPath,
        ...getRtkManagedEnv(),
        ...(invocation.providerType === 'claude'
          ? { CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS: '1' }
          : {}),
        ...(ambientSecrets?.env ?? {}),
        ...CLAUDE_SESSION_TITLE_OPT_OUT_ENV,
      };

      recordSessionNativeLogin(
        key,
        invocation.providerType === 'claude' &&
          accountProxyRoute === null &&
          aiCreditsRouting === null &&
          !hasUserSuppliedClaudeCredentialInEnv(sdkEnv),
      );
      const connectorManagedRoute: ClaudeConnectorManagedRoute | undefined =
        accountProxyRoute
          ? 'account_proxy'
          : aiCreditsRouting?.organizationId
            ? 'organization_gateway'
            : aiCreditsRouting
              ? 'ai_credits'
              : undefined;
      const connectorManagedEnv =
        accountProxyRoute?.env ?? aiCreditsRouting?.env;
      type ConnectorLaunch = {
        classify(apiKeySource?: unknown): ClaudeConnectorAvailability;
        started: boolean;
        initSeen: boolean;
        apiKeySource?: unknown;
      };
      let latestConnectorAttempt: symbol | undefined;
      let latestConnectorLaunch: ConnectorLaunch | undefined;

      const approvalMode = getApprovalMode();
      approvalSession = interfacePort.broker.createApprovalSession({
        sessionKey: key,
        getTurnUserMessageId: () => getForegroundTurn()?.userMessageId,
        projectId: opts.projectId,
        worktreeId: opts.worktreeId,
        chatId: opts.chatId,
        chatTurn,
        provider: invocation.providerType,
        workspaceRoot: opts.cwd,
        mode: approvalMode,
        sessionRules: opts.sessionApprovalRules ?? [],
        onAwaitingUser: () => ownedKey.markTurnAwaitingUser(),
      });
      setApprovalSessionRef(approvalSession);
      const approvalSessionHandle = approvalSession;

      const approvalResultsByToolUseId = new Map<
        string,
        {
          toolName: string;
          input: Record<string, unknown>;
          result: Promise<PermissionResult>;
        }
      >();
      const rtkRewritesByToolUseId = new Map<
        string,
        Pick<RtkClaudeHookRewrite, 'original' | 'rewritten'>
      >();
      const inputBeforeRtk = (
        toolName: string,
        input: Record<string, unknown>,
        toolUseID: string,
      ): Record<string, unknown> => {
        const rewrite = rtkRewritesByToolUseId.get(toolUseID);
        return toolName === 'Bash' &&
          rewrite &&
          isDeepStrictEqual(rewrite.rewritten, input)
          ? rewrite.original
          : input;
      };

      const ambientTurnDenial = (
        toolName: string,
        toolInput: unknown,
      ): string | null =>
        opts.assistantMode === 'app-advisor'
          ? ambientTurnClaudeToolRefusal(
              {
                projectId: opts.projectId,
                worktreeId: opts.worktreeId,
                chatId: opts.chatId,
              },
              getForegroundTurn()?.userMessageId,
              toolName,
              toolInput,
            )
          : null;
      const botModeDenial = (
        toolName: string,
        toolInput: unknown,
        toolUseId: string | undefined,
        agentId: string | undefined,
      ): Promise<string | null> | null =>
        botModeToolRefusal(
          {
            projectId: opts.projectId,
            worktreeId: opts.worktreeId,
            chatId: opts.chatId,
            chatTurn,
            cwd: opts.cwd,
            ...(toolUseId === undefined ? {} : { toolUseId }),
            ...(agentId === undefined ? {} : { fromSubagent: true }),
          },
          toolName,
          toolInput,
        );

      const authorizeClaudeTool = async (
        toolName: string,
        input: Record<string, unknown>,
        authorizationOptions: {
          title?: string;
          toolUseID?: string;
          agentID?: string;
          signal?: AbortSignal;
          toolFolder?: string;
        },
      ): Promise<PermissionResult> => {
        const ambientDenial = ambientTurnDenial(toolName, input);
        if (ambientDenial !== null) {
          return { behavior: 'deny', message: ambientDenial };
        }
        const modeDenial = await botModeDenial(
          toolName,
          input,
          authorizationOptions.toolUseID,
          authorizationOptions.agentID,
        );
        if (modeDenial !== null)
          return { behavior: 'deny', message: modeDenial };
        if (
          authorizationOptions.agentID &&
          CLAUDE_SECRET_TOOL_NAMES.has(toolName)
        ) {
          return { behavior: 'deny', message: SUBAGENT_SECRET_REQUEST_DENIAL };
        }
        if (CLAUDE_SECRET_TOOL_NAMES.has(toolName)) {
          return { behavior: 'allow' };
        }
        if (
          getApprovalMode() === 'full-access' &&
          !authorizationOptions.signal?.aborted
        ) {
          return { behavior: 'allow' };
        }
        if (
          opts.assistantMode === 'app-advisor' &&
          opts.appAdvisorRuntime &&
          toolName === APP_ADVISOR_TOOL_REGISTRY.watch_command.claudeToolName
        ) {
          return { behavior: 'allow' };
        }
        const approval = approvalCheckForClaudeTool(toolName, input, opts.cwd, {
          mcpServers: await sessionMcpServers.forTool(
            toolName,
            mcpStatusQuery,
            authorizationOptions.signal,
          ),
          toolFolder: await reportedToolFolder(
            authorizationOptions.toolFolder,
            opts.cwd,
          ),
        });
        if (approval.failClosedReason) {
          return {
            behavior: 'deny',
            message: approval.failClosedReason,
          };
        }
        const { signal } = authorizationOptions;
        if (signal?.aborted) {
          return {
            behavior: 'deny',
            message: APPROVAL_CANCELLED_MESSAGE,
          };
        }
        try {
          const requirements = [
            approval,
            ...(approval.additionalRequirements ?? []),
          ];
          for (const requirement of requirements) {
            const outcome = await approvalSessionHandle.check(
              requirement.check,
              {
                title: requirement.titleTool
                  ? `${invocation.providerType === 'claude' ? 'Claude' : 'Agent'} wants to use ${requirement.titleTool}`
                  : (authorizationOptions.title ??
                    `${invocation.providerType === 'claude' ? 'Claude' : 'Agent'} wants to use ${toolName}`),
                details: requirement.details,
                ...(requirement.check.kind === 'command' &&
                typeof input.maxAttempts === 'number' &&
                typeof input.intervalSeconds === 'number'
                  ? {
                      description: `Repeated command in ${opts.cwd}: up to ${input.maxAttempts} attempts, ${input.intervalSeconds} seconds between attempts, 60-second timeout each.`,
                    }
                  : {}),
                suggestedTarget: requirement.suggestedTarget,
                ...(signal && { signal }),
                ...(authorizationOptions.toolUseID
                  ? { toolUseId: authorizationOptions.toolUseID }
                  : {}),
                ...(authorizationOptions.agentID
                  ? { subagentId: authorizationOptions.agentID }
                  : {}),
              },
            );
            if (signal?.aborted) {
              return {
                behavior: 'deny',
                message: APPROVAL_CANCELLED_MESSAGE,
              };
            }
            if (outcome.decision !== 'allow') {
              return {
                behavior: 'deny',
                message: outcome.message?.trim()
                  ? outcome.message
                  : POLICY_DENIED_FALLBACK_MESSAGE,
                ...(outcome.stopTurn ? { interrupt: true } : {}),
              };
            }
          }
          const afterCard = await botModeDenial(
            toolName,
            input,
            authorizationOptions.toolUseID,
            authorizationOptions.agentID,
          );
          return afterCard === null
            ? { behavior: 'allow' }
            : { behavior: 'deny', message: afterCard };
        } catch {
          return {
            behavior: 'deny',
            message: signal?.aborted
              ? APPROVAL_CANCELLED_MESSAGE
              : APPROVAL_CHECK_FAILED_MESSAGE,
          };
        }
      };

      const authorizeClaudeToolOnce = (
        toolName: string,
        input: Record<string, unknown>,
        authorizationOptions: {
          title?: string;
          toolUseID?: string;
          agentID?: string;
          signal?: AbortSignal;
          toolFolder?: string;
        },
      ): Promise<PermissionResult> => {
        const toolUseID = authorizationOptions.toolUseID;
        if (!toolUseID) {
          return authorizeClaudeTool(toolName, input, authorizationOptions);
        }
        const existing = approvalResultsByToolUseId.get(toolUseID);
        if (existing) {
          if (
            existing.toolName !== toolName ||
            !isDeepStrictEqual(existing.input, input)
          ) {
            return Promise.resolve({
              behavior: 'deny',
              message:
                'Conflicting tool input reused an approval identity; denied by default.',
            });
          }
          return existing.result;
        }
        const result = authorizeClaudeTool(
          toolName,
          input,
          authorizationOptions,
        );
        approvalResultsByToolUseId.set(toolUseID, {
          toolName,
          input,
          result,
        });
        return result;
      };

      const answerClaudeModHotReloadQuestion = async (
        input: Record<string, unknown>,
        questionOptions: { toolUseID?: string; signal?: AbortSignal },
      ): Promise<PermissionResult> => {
        const toolUseId = questionOptions.toolUseID;
        if (toolUseId && emitEarlyClaudeEvent) {
          earlyClaudeToolUseIds.add(toolUseId);
          emitEarlyClaudeEvent({
            type: 'assistant',
            parent_tool_use_id: null,
            session_id: claudeProviderSessionId ?? key,
            message: {
              id: `canopy-${toolUseId}`,
              type: 'message',
              role: 'assistant',
              model: '<synthetic>',
              content: [
                {
                  type: 'tool_use',
                  id: toolUseId,
                  name: 'AskUserQuestion',
                  input,
                },
              ],
            },
          });
        }
        try {
          const answers = await interfacePort.broker.requestUserAnswers({
            sessionKey: key,
            projectId: opts.projectId,
            worktreeId: opts.worktreeId,
            chatId: opts.chatId,
            questions: claudeModHotReloadQuestions(input),
            personOnly: true,
            providerType: 'claude',
            model: opts.model,
            onAwaitingUser: (): void => ownedKey.markTurnAwaitingUser(),
            ...(questionOptions.toolUseID
              ? { toolUseId: questionOptions.toolUseID }
              : {}),
            ...(questionOptions.signal
              ? { signal: questionOptions.signal }
              : {}),
          });
          if (
            answers.some((answer) =>
              answer.selectedOptions.includes(CLAUDE_MOD_HOT_RELOAD_ACCEPT),
            )
          ) {
            claudeModHotReloadAcceptedEpoch = currentClaudeModConsentEpoch();
          }
          return {
            behavior: 'allow',
            updatedInput: withClaudeModHotReloadAnswers(input, answers),
          };
        } catch {
          return {
            behavior: 'deny',
            message: 'The Mods Claude writes in this session stay off.',
          };
        }
      };

      const canUseTool: CanUseTool = async (
        toolName,
        input,
        canUseToolOptions,
      ): Promise<PermissionResult> => {
        if (
          isClaudeModHotReloadQuestion(
            toolName,
            input,
            canUseToolOptions.toolUseID,
          )
        ) {
          return answerClaudeModHotReloadQuestion(input, canUseToolOptions);
        }
        if (toolName !== 'ExitPlanMode') {
          const judged = inputBeforeRtk(
            toolName,
            input,
            canUseToolOptions.toolUseID,
          );
          return authorizeClaudeToolOnce(toolName, judged, {
            title: judged === input ? canUseToolOptions.title : undefined,
            toolUseID: canUseToolOptions.toolUseID,
            agentID: canUseToolOptions.agentID,
            signal: canUseToolOptions.signal,
          });
        }
        const planRefusal = await planExitRefusal({
          projectId: opts.projectId,
          worktreeId: opts.worktreeId,
          chatId: opts.chatId,
          ...(canUseToolOptions.agentID === undefined
            ? {}
            : { fromSubagent: true }),
        });
        if (planRefusal !== null)
          return { behavior: 'deny' as const, message: planRefusal };
        let trackedPlan: TrackedPlanData | null = null;
        if (!isCoworkWorkspace(opts.projectId)) {
          try {
            trackedPlan = await upsertPlanModeTrackedPlan(
              trackedPlansBySession,
              key,
              opts.projectId,
              opts.worktreeId,
              opts.chatId,
              invocation.providerType,
              input,
            );
          } catch {}
        }
        const pendingInstruction = trackedPlan
          ? await buildPlanFileSystemInstruction({
              projectId: opts.projectId,
              worktreeId: opts.worktreeId,
              planId: trackedPlan.id,
            }).catch(() => null)
          : null;
        const planExitEvent: PlanExitRequestEvent = {
          requestId: randomUUID(),
          projectId: opts.projectId,
          worktreeId: opts.worktreeId,
          chatId: opts.chatId,
          source: invocation.providerType,
          reviewMode: 'manual',
          toolInput: input,
          ...(trackedPlan
            ? {
                planId: trackedPlan.id,
                revisionNumber: trackedPlan.latestRevisionNumber,
              }
            : {}),
          ...(pendingInstruction
            ? { pendingSystemInstructions: [pendingInstruction] }
            : {}),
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

        planHandoff = { turn: getForegroundTurn() };
        return {
          behavior: 'deny' as const,
          message:
            'Plan shared with the user for review. Stay in plan mode and await their next message.',
          interrupt: true,
        };
      };

      const approvalPreToolUseHook = async (
        input: HookInput,
        toolUseID: string | undefined,
        hookOptions: { signal: AbortSignal },
      ): Promise<HookJSONOutput> => {
        if (input.hook_event_name !== 'PreToolUse') return { continue: true };
        const ambientDenial = ambientTurnDenial(
          input.tool_name,
          input.tool_input,
        );
        if (ambientDenial !== null) {
          return {
            hookSpecificOutput: {
              hookEventName: 'PreToolUse',
              permissionDecision: 'deny',
              permissionDecisionReason: ambientDenial,
            },
          };
        }
        if (input.tool_name === 'ExitPlanMode') return { continue: true };
        if (input.agent_id === undefined) ensureRunningTurnForToolCall();
        const modeDenial = await botModeDenial(
          input.tool_name,
          input.tool_input,
          toolUseID ?? input.tool_use_id,
          input.agent_id,
        );
        if (modeDenial !== null) {
          return {
            hookSpecificOutput: {
              hookEventName: 'PreToolUse',
              permissionDecision: 'deny',
              permissionDecisionReason: modeDenial,
            },
          };
        }
        if (input.tool_name === 'Skill') {
          const turn = skillUsage.claimToolCall(
            toolUseID ?? input.tool_use_id,
            Boolean(input.agent_id),
          );
          if (
            turn &&
            isRecord(input.tool_input) &&
            typeof input.tool_input.skill === 'string'
          ) {
            const inventory = await loadCachedInventory(
              invocationProvider,
            ).catch(() => null);
            const token = input.tool_input.skill;
            skillUsage.observeInvocation(
              turn,
              /^[/$]/.test(token) ? token : `/${token}`,
              inventory?.entries.filter(
                (entry) => entry.provider === invocationProvider,
              ) ?? [],
            );
          }
        }
        if (!isRecord(input.tool_input)) {
          return {
            hookSpecificOutput: {
              hookEventName: 'PreToolUse',
              permissionDecision: 'deny',
              permissionDecisionReason:
                'Malformed tool input; denied by default.',
            },
          };
        }
        if (input.agent_id && CLAUDE_SECRET_TOOL_NAMES.has(input.tool_name)) {
          return {
            hookSpecificOutput: {
              hookEventName: 'PreToolUse',
              permissionDecision: 'deny',
              permissionDecisionReason: SUBAGENT_SECRET_REQUEST_DENIAL,
            },
          };
        }
        if (input.tool_name === 'Read' || input.tool_name === 'Grep') {
          const redirect = await secretFileReadRedirect(
            input.tool_name === 'Read'
              ? input.tool_input.file_path
              : input.tool_input.path,
            opts.cwd,
          );
          if (redirect) {
            return {
              hookSpecificOutput: {
                hookEventName: 'PreToolUse',
                permissionDecision: 'deny',
                permissionDecisionReason: redirect,
              },
            };
          }
        }
        if (
          (input.tool_name === 'Read' ||
            input.tool_name === 'Grep' ||
            input.tool_name === 'Glob' ||
            input.tool_name === 'Bash') &&
          codeGraphAvailableThisTurn &&
          codeGraphCustomSourceExtensionsThisTurn === undefined
        ) {
          codeGraphCustomSourceExtensionsThisTurn =
            await loadConfiguredClaudeCodeGraphSourceExtensions({
              projectId: opts.projectId,
              worktreeId: opts.worktreeId,
            });
        }
        const graphScope = {
          projectId: opts.projectId,
          worktreeId: opts.worktreeId,
          chatId: opts.chatId,
          cwd: opts.cwd,
          turn: codeGraphOrientationTurn,
        };
        const graphCallId = toolUseID ?? input.tool_use_id;
        if (graphCallId && isClaudeCodeGraphToolName(input.tool_name)) {
          await beginClaudeCodeGraphToolCall(
            graphScope,
            graphCallId,
            input.tool_name,
          );
        }
        const steering = await steerClaudeCodeGraphToolUse(graphScope, {
          toolName: input.tool_name,
          toolInput: input.tool_input,
          cwd: opts.cwd,
          graphAvailable: codeGraphAvailableThisTurn,
          customSourceExtensions: codeGraphCustomSourceExtensionsThisTurn,
          orientationBlocked: codeGraphOrientationBlockedThisTurn,
        });
        if (steering?.decision === 'deny') {
          return {
            hookSpecificOutput: {
              hookEventName: 'PreToolUse',
              permissionDecision: 'deny',
              permissionDecisionReason: steering.context,
            },
          };
        }
        const advisoryContext = steering?.context;
        const bookkeepingContext =
          isPlanModeEnabled() &&
          isClaudePlanModeBookkeepingTool(input.tool_name)
            ? CLAUDE_PLAN_MODE_BOOKKEEPING_CONTEXT
            : undefined;
        if (getApprovalMode() === 'full-access') {
          if (isPlanModeEnabled()) {
            const planContext = advisoryContext ?? bookkeepingContext;
            return {
              hookSpecificOutput: {
                hookEventName: 'PreToolUse',
                permissionDecision: 'allow',
                ...(planContext ? { additionalContext: planContext } : {}),
              },
            };
          }
          if (advisoryContext) {
            return {
              hookSpecificOutput: {
                hookEventName: 'PreToolUse',
                additionalContext: advisoryContext,
              },
            };
          }
          return { continue: true };
        }
        const result = await authorizeClaudeToolOnce(
          input.tool_name,
          input.tool_input,
          {
            toolUseID: toolUseID ?? input.tool_use_id,
            agentID: input.agent_id,
            signal: hookOptions.signal,
            toolFolder: input.cwd,
          },
        );
        const permissionDecisionReason =
          result.behavior === 'deny'
            ? result.message
            : 'Approved by the application approval policy.';
        if (
          result.behavior === 'deny' &&
          isClaudeCodeGraphToolName(input.tool_name)
        ) {
          codeGraphOrientationBlockedThisTurn = true;
        }
        const modelContext =
          advisoryContext ??
          (result.behavior === 'allow' ? bookkeepingContext : undefined);
        const hookSpecificOutput = {
          hookEventName: 'PreToolUse' as const,
          permissionDecision: result.behavior,
          permissionDecisionReason,
          ...(modelContext ? { additionalContext: modelContext } : {}),
        };
        if (result.behavior === 'deny' && result.interrupt === true) {
          return {
            continue: false,
            stopReason:
              permissionDecisionReason ?? 'Tool call denied and turn stopped.',
            hookSpecificOutput,
          };
        }
        return { hookSpecificOutput };
      };

      const codeGraphPostToolUseHook = async (
        input: HookInput,
        toolUseId: string | undefined,
      ): Promise<HookJSONOutput> => {
        const toolName = 'tool_name' in input ? input.tool_name : undefined;
        if (isClaudeCodeGraphPostToolUse(input.hook_event_name, toolName)) {
          const answer = readClaudeCodeGraphToolAnswer(
            'tool_response' in input ? input.tool_response : undefined,
          );
          if (!answer.failed) {
            codeGraphOrientationBlockedThisTurn = false;
            await recordClaudeCodeGraphOrientation(
              {
                projectId: opts.projectId,
                worktreeId: opts.worktreeId,
                chatId: opts.chatId,
                cwd: opts.cwd,
                turn: codeGraphOrientationTurn,
              },
              {
                toolUseId:
                  toolUseId ??
                  ('tool_use_id' in input ? input.tool_use_id : undefined),
                rebuildsGraph:
                  toolName !== undefined &&
                  isClaudeCodeGraphBuildToolName(toolName),
                answeredBuildAt: answer.lastBuildAt,
              },
            );
          }
        }
        return { continue: true };
      };

      const codeGraphSubagentStartHook = (
        input: HookInput,
      ): Promise<HookJSONOutput> => {
        if (
          input.hook_event_name !== 'SubagentStart' ||
          !codeGraphAvailableThisTurn
        ) {
          return Promise.resolve({ continue: true });
        }
        return Promise.resolve({
          hookSpecificOutput: {
            hookEventName: 'SubagentStart',
            additionalContext: claudeCodeGraphSteeringContext(),
          },
        });
      };

      const sessionCronHook = (input: HookInput): Promise<HookJSONOutput> => {
        recordClaudeSessionCronHookInput(key, input);
        return Promise.resolve({ continue: true });
      };

      const rtkHooks = buildRtkClaudeHooks({
        rtkBinaryPath,
        cwd: opts.cwd,
        answersAskRules: true,
        env: sdkEnv,
        isEnabled: isRtkEnabled,
        onRewrite: ({ toolUseId, original, rewritten }): void => {
          if (toolUseId !== undefined)
            rtkRewritesByToolUseId.set(toolUseId, { original, rewritten });
        },
      });

      const systemPromptAppend = [
        opts.systemPromptAppend,
        managedDelegation?.systemPromptGuidance,
        ledger.tools?.systemPrompt(),
      ]
        .filter(Boolean)
        .join('\n\n');

      const nativeMemoryOptions = claudeNativeMemoryOptions(
        localMemoryEnabled,
        {
          ...thinkingOptions.settings,
          ...(accountProxyRoute ? { env: accountProxyRoute.env } : {}),
          permissions: {
            deny: ambientSecretDenyRules(),
            ...(approvalMode !== 'full-access' ? { ask: ['*'] } : {}),
          },
          useAutoModeDuringPlan: false,
        },
      );
      const admittedSdkSettings = claudeModAdmission?.settings
        ? mergeClaudeModAdmissionSettings(
            nativeMemoryOptions.settings ?? {},
            claudeModAdmission.settings,
          )
        : undefined;
      const connectorSettingsEnv = (
        admittedSdkSettings ?? nativeMemoryOptions.settings
      )?.env;
      const promptSuggestionsEnabled =
        invocation.providerType === 'claude' &&
        (await readPromptSuggestionsEnabled());

      const buildSdkOptions = (attempt: symbol): QueryOptions => ({
        ...(claudeMaxTurns === null ? {} : { maxTurns: claudeMaxTurns }),
        cwd: opts.cwd,
        abortController,
        pathToClaudeCodeExecutable: getBundledClaudeBinaryPath(),
        spawnClaudeCodeProcess: (options): SpawnedProcess => {
          const skippedNotice = buildClaudeModsSkippedEvent(key);
          let launch: ConnectorLaunch | undefined;
          if (
            invocation.providerType === 'claude' &&
            latestConnectorAttempt === attempt
          ) {
            const launchId = randomUUID();
            launch = {
              classify: (apiKeySource): ClaudeConnectorAvailability =>
                classifyClaudeConnectorAvailability(
                  launchId,
                  options.env,
                  connectorManagedRoute,
                  apiKeySource,
                  {
                    ...(isRecord(connectorSettingsEnv)
                      ? { settingsEnv: connectorSettingsEnv }
                      : {}),
                    ...(connectorManagedEnv
                      ? { managedEnv: connectorManagedEnv }
                      : {}),
                  },
                ),
              started: false,
              initSeen: false,
            };
            latestConnectorLaunch = launch;
          }
          return spawnHostedProcess(options, (): void => {
            if (
              !ownsSession() ||
              abortController.signal.aborted ||
              latestConnectorAttempt !== attempt
            )
              return;
            const emitLaunchEvent = (event: unknown): void => {
              const warn = (): void =>
                logMainProcessWarn(
                  '[claude-session] Failed to admit process-start metadata',
                );
              try {
                void Promise.resolve(emitEvent(event)).catch(warn);
              } catch {
                warn();
              }
            };
            if (launch && latestConnectorLaunch === launch && !launch.started) {
              launch.started = true;
              emitLaunchEvent({
                type: CLAUDE_CONNECTOR_AVAILABILITY_EVENT,
                availability: launch.classify(launch.apiKeySource),
              });
            }
            if (skippedNotice) emitLaunchEvent(skippedNotice);
          });
        },
        env: sdkEnv,
        ...(invocation.providerType === 'claude'
          ? { perTaskStopAffordance: true }
          : {}),
        ...(promptSuggestionsEnabled ? { promptSuggestions: true } : {}),
        systemPrompt: {
          type: 'preset',
          preset: 'claude_code',
          ...(systemPromptAppend ? { append: systemPromptAppend } : {}),
        },
        settingSources: ['user', 'project', 'local'],
        ...(approvalMode !== 'full-access'
          ? {
              managedSettings: {
                permissions: { ask: ['*'] },
              },
            }
          : { managedSettings: claudeManagedSettingsGuard() }),
        ...thinkingOptions,
        ...nativeMemoryOptions,
        ...(claudeModAdmission && admittedSdkSettings
          ? { settings: admittedSdkSettings }
          : {}),
        ...(routedSdkModel ? { model: routedSdkModel } : {}),
        ...(opts.nativeHistory ? { persistSession: false } : {}),
        ...(opts.sdkSessionId &&
        !opts.nativeHistory &&
        !forkResumePointRejected &&
        !lostSessionRestarted
          ? { resume: opts.sdkSessionId }
          : {}),
        ...(opts.sdkSessionId &&
        opts.claudeForkSession &&
        !forkResumePointRejected
          ? { forkSession: true }
          : {}),
        ...(opts.sdkSessionId &&
        opts.claudeForkSession &&
        isClaudeChainUuid(opts.claudeForkResumeAt) &&
        !forkResumePointRejected
          ? { resumeSessionAt: opts.claudeForkResumeAt }
          : {}),
        ...(sdkPlugins.length > 0 ? { plugins: sdkPlugins } : {}),
        permissionMode: claudePermissionModeFor(
          approvalMode,
          isPlanModeEnabled(),
        ),
        ...(approvalMode === 'full-access'
          ? { allowDangerouslySkipPermissions: true }
          : {}),
        sandbox: {
          ripgrep: {
            command: getBundledRgBinaryPath(),
          },
        },
        hooks: {
          ...rtkHooks,
          PreToolUse: [
            ...(rtkHooks.PreToolUse ?? []),
            { matcher: '*', hooks: [approvalPreToolUseHook] },
            { matcher: 'CronCreate|ScheduleWakeup', hooks: [sessionCronHook] },
            ...(managedDelegation
              ? [
                  {
                    matcher: '*',
                    hooks: [
                      (
                        input: HookInput,
                        toolUseId: string | undefined,
                      ): Promise<HookJSONOutput> => {
                        if (input.hook_event_name !== 'PreToolUse')
                          return Promise.resolve({ continue: true });
                        if (
                          [
                            'Agent',
                            'Task',
                            'TaskOutput',
                            'TaskStop',
                            'SendMessage',
                            'TeamCreate',
                            'TeamDelete',
                          ].includes(input.tool_name)
                        )
                          return Promise.resolve({
                            hookSpecificOutput: {
                              hookEventName: 'PreToolUse',
                              permissionDecision: 'deny',
                              permissionDecisionReason:
                                'Native delegation is unavailable in this managed parent session.',
                            },
                          });
                        if (
                          !isWatchDelegatesCompatibilityName(
                            input.tool_name,
                            'claude',
                            BRAND.tools.namespace,
                          ) &&
                          !managedDelegation.ownsTool(input.tool_name)
                        )
                          return Promise.resolve({ continue: true });
                        if (input.agent_id === undefined)
                          ensureRunningTurnForToolCall();
                        const bound = managedDelegation.parent.bindClaude(
                          managedDelegation.bareClaudeName(input.tool_name),
                          input.tool_input,
                          toolUseId ?? input.tool_use_id,
                          input.agent_id,
                        );
                        const approvalIdentity = toolUseId ?? input.tool_use_id;
                        const approved =
                          approvalResultsByToolUseId.get(approvalIdentity);
                        if (
                          bound.ok &&
                          approved &&
                          approved.toolName === input.tool_name &&
                          isDeepStrictEqual(approved.input, input.tool_input)
                        ) {
                          const clonedBoundValue: unknown = JSON.parse(
                            JSON.stringify(bound.value),
                          );
                          if (!isRecord(clonedBoundValue))
                            return Promise.resolve({
                              hookSpecificOutput: {
                                hookEventName: 'PreToolUse',
                                permissionDecision: 'deny',
                                permissionDecisionReason:
                                  'Managed tool input could not be retained safely.',
                              },
                            });
                          approvalResultsByToolUseId.set(approvalIdentity, {
                            ...approved,
                            input: clonedBoundValue,
                          });
                        }
                        return Promise.resolve(
                          bound.ok
                            ? {
                                hookSpecificOutput: {
                                  hookEventName: 'PreToolUse',
                                  updatedInput: bound.value,
                                },
                              }
                            : {
                                hookSpecificOutput: {
                                  hookEventName: 'PreToolUse',
                                  permissionDecision: 'deny',
                                  permissionDecisionReason: bound.error.message,
                                },
                              },
                        );
                      },
                    ],
                  },
                ]
              : []),
          ],
          PostToolUse: [
            {
              matcher: '*',
              hooks: [
                codeGraphPostToolUseHook,
                ...(managedDelegation
                  ? [
                      (
                        input: HookInput,
                        toolUseId: string | undefined,
                      ): Promise<HookJSONOutput> => {
                        if (
                          input.hook_event_name === 'PostToolUse' &&
                          !input.agent_id &&
                          managedDelegation.ownsTool(input.tool_name)
                        ) {
                          const callId = toolUseId ?? input.tool_use_id;
                          managedDelegation.parent.acknowledgeTool(
                            callId,
                            `claude:${input.session_id}:${callId}`,
                          );
                        }
                        return Promise.resolve({ continue: true });
                      },
                    ]
                  : []),
              ],
            },
            { matcher: 'CronCreate|CronDelete', hooks: [sessionCronHook] },
          ],
          SubagentStart: [
            { matcher: '*', hooks: [codeGraphSubagentStartHook] },
          ],
          Stop: [{ hooks: [sessionCronHook] }],
        },
        disallowedTools: [
          'AskUserQuestion',
          'ScheduleWakeup',
          ...(managedDelegation
            ? [
                'Agent',
                'Task',
                'TaskOutput',
                'TaskStop',
                'SendMessage',
                'TeamCreate',
                'TeamDelete',
              ]
            : []),
        ],
        mcpServers: { ...resolvedMcpServers, ...canopyMcpServers },
        canUseTool,
      });

      let forkResumeRetryPending = false;
      const canRetryWithoutForkResumePoint = (): boolean =>
        forkResumePointRequested &&
        !forkResumePointRejected &&
        !forkResumePointAccepted;
      const observabilityQueryId = `chat:${key}`;
      const createSdkQuery = (
        prompt: Parameters<typeof claudeQuery>[0]['prompt'],
      ): Query => {
        const attempt = Symbol();
        latestConnectorAttempt = attempt;
        latestConnectorLaunch = undefined;
        const built = buildSdkOptions(attempt);
        const queryOptions = hostedClaudeSdkAttempt
          ? watchHostedPlanExit(hostedClaudeSdkAttempt(built), () => {
              planHandoff = { turn: getForegroundTurn() };
            })
          : built;
        const resumeSessionId = queryOptions.resume;
        if (invocationProvider === 'claude') {
          getExecutionObservabilityIngest().beginClaudeQuery(
            observabilityQueryId,
            typeof resumeSessionId === 'string' && resumeSessionId.trim()
              ? {
                  sessionId: resumeSessionId,
                  fork: queryOptions.forkSession === true,
                }
              : undefined,
          );
        }
        try {
          return claudeQuery({ prompt, options: queryOptions });
        } catch (error) {
          if (invocationProvider === 'claude') {
            getExecutionObservabilityIngest().endClaudeQuery(
              observabilityQueryId,
            );
          }
          throw error;
        }
      };
      const startAttempt = (): Query => {
        const prompt = nextPromptAttempt(++currentPromptAttempt);
        const attempt = __CANOPY_E2E__
          ? createE2eClaudeQueryWithPrelude({
              scope: {
                projectId: opts.projectId,
                worktreeId: opts.worktreeId,
                chatId: opts.chatId,
              },
              prompt,
              createQuery: createSdkQuery,
            })
          : createSdkQuery(prompt);
        setQueryRef(attempt);
        mcpStatusQuery = attempt;
        claudeModSurface.restart();
        if (ownsSession()) {
          if (ownedKey.ownsKeyResources()) resetSessionLiveBackgroundTasks(key);
          ownedKey.recordSessionEvent({
            type: 'phase',
            phase: 'claude.query_started',
          });
        }
        return attempt;
      };

      let queryResult = startAttempt();
      for (;;) {
        try {
          const attempt = queryResult;
          const iterator = attempt[Symbol.asyncIterator]();
          const queue: Array<{
            data: Record<string, unknown>;
            receipt: ClaudeEventReceipt;
            receivedAt: number;
          }> = [];
          const waiters = new Set<() => void>();
          const wake = (): void => {
            waiters.forEach((resolve) => resolve());
            waiters.clear();
          };
          const waitForChange = (): Promise<void> =>
            new Promise((resolve) => {
              waiters.add(resolve);
            });
          const pushReceived = (data: Record<string, unknown>): void => {
            queue.push({
              data,
              receipt: receiveEvent(data),
              receivedAt: Date.now(),
            });
            wake();
          };
          steerContinuation?.setSink(pushReceived);
          emitEarlyClaudeEvent = (data): void => {
            if (steerContinuation) steerContinuation.accept(data, true);
            else pushReceived(data);
          };
          let readerStopped = false;
          let readerFinished = false;
          let iteratorCompleted = false;
          let readerFailure: { error: unknown } | undefined;
          let saturated = false;
          const stopReader = (): void => {
            readerStopped = true;
            wake();
          };
          const onAbort = (): void => {
            steerContinuation?.release();
            fenceSteeringForTerminal({ type: 'error' });
            stopReader();
          };
          abortController.signal.addEventListener('abort', onAbort, {
            once: true,
          });
          const reader = (async (): Promise<void> => {
            try {
              while (!readerStopped) {
                while (
                  queue.length >= CLAUDE_RECEIPT_QUEUE_LIMIT &&
                  !readerStopped
                ) {
                  if (!saturated) {
                    saturated = true;
                    getExecutionObservabilityIngest().recordSessionDiagnostic({
                      version: 1,
                      timestamp: new Date().toISOString(),
                      kind: 'claude_event_receipt_backlog',
                      sessionKey: key,
                      projectId: opts.projectId,
                      worktreeId: opts.worktreeId,
                      chatId: opts.chatId,
                      providerType: 'claude',
                      claudeReceiptQueueDepth: queue.length,
                      claudeReceiptOldestWaitMs: Math.max(
                        0,
                        Date.now() - queue[0].receivedAt,
                      ),
                    });
                  }
                  await waitForChange();
                }
                if (readerStopped) break;
                const next = await iterator.next();
                if (next.done) {
                  iteratorCompleted = true;
                  if (!forkResumeRetryPending && !lostSessionRetryPending)
                    fenceSteeringForTerminal({ type: 'error' });
                  break;
                }
                if (abortController.signal.aborted) stopReader();
                if (readerStopped) break;
                const data: unknown = structuredClone(next.value);
                if (!isRecord(data)) continue;
                for (const id of claudeEndedToolCalls(data))
                  rtkRewritesByToolUseId.delete(id);
                if (isEarlyClaudeToolUseCopy(data, earlyClaudeToolUseIds)) {
                  continue;
                }
                if (isClaudeModSurfaceMessage(data)) {
                  claudeModSurface.receive(data);
                  continue;
                }
                if (
                  (opts.claudeForkStartsFresh || forkResumePointRejected) &&
                  data.type === 'system' &&
                  data.subtype === 'init'
                )
                  data.canopy_fork_model_context = 'fresh';
                if (
                  canRetryWithoutForkResumePoint() &&
                  isClaudeForkResumePointRejection(data)
                ) {
                  forkResumeRetryPending = true;
                  continue;
                }
                if (
                  canRestartLostSession() &&
                  isClaudeLostSessionRejection(data)
                ) {
                  lostSessionRetryPending = true;
                  continue;
                }
                if (
                  canRestartLostSession() &&
                  (data.type === 'assistant' ||
                    (data.type === 'system' && data.subtype === 'init'))
                ) {
                  lostSessionResumed = true;
                  bufferedPrompts.length = 0;
                }
                if (forkResumePointRequested && !forkResumePointRejected) {
                  forkResumePointAccepted = true;
                  bufferedPrompts.length = 0;
                }
                if (
                  data.type === 'system' &&
                  data.subtype === 'init' &&
                  typeof data.session_id === 'string' &&
                  data.parent_tool_use_id == null
                ) {
                  const launch = latestConnectorLaunch;
                  delete data.canopy_claude_connector_availability;
                  if (launch && !launch.initSeen && ownsSession()) {
                    launch.initSeen = true;
                    launch.apiKeySource = data.apiKeySource;
                    if (launch.started) {
                      data.canopy_claude_connector_availability =
                        launch.classify(data.apiKeySource);
                    }
                  }
                  claudeProviderSessionId = data.session_id;
                  sessionMcpServers.observeInit(data);
                  claudeModSurface.init(data);
                  const { slash_commands: names } = data;
                  if (Array.isArray(names)) {
                    void addSessionSlashCommands(
                      {
                        projectId: opts.projectId,
                        worktreeId: opts.worktreeId,
                        chatId: opts.chatId,
                      },
                      names.filter(
                        (name): name is string => typeof name === 'string',
                      ),
                      () => queryResult.supportedCommands(),
                    ).catch((error: unknown): void => {
                      logMainProcessWarn(
                        '[claude-session] Could not add session slash commands:',
                        error,
                      );
                    });
                  }
                }
                if (isClaudeRootTerminalEvent(data)) {
                  recordClaudeSessionModConsent();
                }
                if (
                  isClaudeRootTerminalEvent(data) ||
                  isClaudeRootErrorEvent(data)
                ) {
                  if (
                    data.type === 'result' &&
                    data.terminal_reason === 'aborted_tools' &&
                    planHandoff !== undefined &&
                    planHandoff.turn === getForegroundTurn()
                  ) {
                    data.canopy_plan_handoff = true;
                  }
                  planHandoff = undefined;
                }
                if (steerContinuation) steerContinuation.accept(data);
                else pushReceived(data);
              }
            } catch (error: unknown) {
              steerContinuation?.release();
              readerFailure = { error };
              if (
                !(
                  canRetryWithoutForkResumePoint() &&
                  (forkResumeRetryPending ||
                    isClaudeForkResumePointRejection(error))
                ) &&
                !(
                  canRestartLostSession() &&
                  (lostSessionRetryPending ||
                    isClaudeLostSessionRejection(error))
                )
              )
                fenceSteeringForTerminal({ type: 'error' });
            } finally {
              steerContinuation?.release();
              readerFinished = true;
              wake();
            }
          })().catch((error: unknown): void => {
            readerFailure = { error };
          });
          try {
            for (;;) {
              while (queue.length === 0 && !readerFinished)
                await waitForChange();
              const item = queue.shift();
              if (!item) break;
              if (queue.length === 0) saturated = false;
              wake();
              const { data, receipt } = item;
              if (isClaudeTaskNotificationPreludeResult(data)) {
                if (receipt.hasForegroundTurn) {
                  data.canopy_session_continues = true;
                  const admission = emitEvent(data, undefined, receipt);
                  if (admission) await admission;
                } else {
                  recordChatEventDropped({
                    projectId: opts.projectId,
                    worktreeId: opts.worktreeId,
                    chatId: opts.chatId,
                    providerType: 'claude',
                    gate: 'claude_prelude_without_turn',
                    reason: 'no_foreground_turn',
                    data,
                  });
                }
                continue;
              }
              if (data.type === 'prompt_suggestion') {
                const turnUserMessageId = suggestibleTurnUserMessageId;
                suggestibleTurnUserMessageId = undefined;
                if (
                  turnUserMessageId !== undefined &&
                  getForegroundTurn() === undefined &&
                  messageQueue.length === 0
                ) {
                  void sendPromptSuggestion(
                    interfacePort,
                    {
                      projectId: opts.projectId,
                      worktreeId: opts.worktreeId,
                      chatId: opts.chatId,
                    },
                    data.suggestion,
                    turnUserMessageId,
                  ).catch(() => undefined);
                }
                continue;
              }
              if (isClaudeRootInitEvent(data))
                suggestibleTurnUserMessageId = undefined;
              const foregroundTurn = getForegroundTurn();
              if (
                invocationProvider === 'claude' &&
                data.type === 'assistant' &&
                (!('parent_tool_use_id' in data) ||
                  data.parent_tool_use_id == null) &&
                foregroundTurn &&
                isRecord(data.message) &&
                isRecord(data.message.usage)
              ) {
                const endTokens = claudeContextEndTokens(data.message.usage);
                if (endTokens !== undefined) {
                  lastRootAssistantContext = {
                    turn: foregroundTurn,
                    endTokens,
                  };
                }
              }
              if (
                invocationProvider === 'claude' &&
                data.type === 'result' &&
                foregroundTurn
              ) {
                const endTokens =
                  lastRootAssistantContext?.turn === foregroundTurn
                    ? lastRootAssistantContext.endTokens
                    : undefined;
                captureClaudeContextSnapshot({
                  summary: getContextUsageForClaudeSession(
                    opts.projectId,
                    opts.worktreeId,
                    opts.chatId,
                  ),
                  includeCategories: true,
                  ...(endTokens === undefined ? {} : { endTokens }),
                  ...(foregroundTurn.userMessageId
                    ? { userMessageId: foregroundTurn.userMessageId }
                    : {}),
                  onSnapshot: (snapshot): void => {
                    getExecutionObservabilityIngest().observeChatEvent(
                      opts.projectId,
                      opts.worktreeId,
                      opts.chatId,
                      snapshot,
                    );
                  },
                });
                lastRootAssistantContext = undefined;
              }
              const isTerminal =
                isClaudeRootTerminalEvent(data) || isClaudeRootErrorEvent(data);
              if (isTerminal) {
                terminalEmitted = true;
                terminalTurn = receipt.eventTurn;
                markReceiptTurnIdle(receipt);
                suggestibleTurnUserMessageId =
                  data.type === 'result' &&
                  data.subtype === 'success' &&
                  data.is_error !== true &&
                  receipt.runningTurn?.origin === 'user'
                    ? receipt.runningTurn.userMessageId
                    : undefined;
              }
              const admission = emitEvent(data, undefined, receipt);
              if (admission) await admission;
              if (isTerminal) clearActiveTurn(receipt);
            }
            if (readerFailure) throw readerFailure.error;
            if (
              readerStopped &&
              abortController.signal.aborted &&
              !iteratorCompleted
            )
              throw new Error('Operation aborted');
          } finally {
            stopReader();
            abortController.signal.removeEventListener('abort', onAbort);
            try {
              if (!iteratorCompleted) attempt.close?.();
            } finally {
              await reader;
              if (!iteratorCompleted) await iterator.return?.();
            }
          }
        } catch (error: unknown) {
          if (
            canRetryWithoutForkResumePoint() &&
            (forkResumeRetryPending || isClaudeForkResumePointRejection(error))
          )
            forkResumeRetryPending = true;
          else if (
            canRestartLostSession() &&
            (lostSessionRetryPending || isClaudeLostSessionRejection(error))
          )
            lostSessionRetryPending = true;
          else throw error;
        } finally {
          if (invocationProvider === 'claude') {
            getExecutionObservabilityIngest().endClaudeQuery(
              observabilityQueryId,
            );
          }
        }
        const restartsLostSession =
          canRestartLostSession() && lostSessionRetryPending;
        if (
          !(
            (canRetryWithoutForkResumePoint() && forkResumeRetryPending) ||
            restartsLostSession
          ) ||
          abortController.signal.aborted
        ) {
          break;
        }
        if (restartsLostSession) {
          lostSessionRestarted = true;
          lostSessionRetryPending = false;
          terminalEmitted = false;
          terminalTurn = undefined;
          ownedKey.recordSessionEvent({
            type: 'phase',
            phase: 'claude.lost_session_restarted',
          });
          await emitEvent({
            type: CANOPY_SESSION_RESTART_EVENT_TYPE,
            provider: invocationProvider,
            timestamp: Date.now(),
            sourceEventId: randomUUID(),
          });
          if (abortController.signal.aborted) break;
          replayBufferedPrompts = true;
          queryResult = startAttempt();
          continue;
        }
        forkResumePointRejected = true;
        forkResumeRetryPending = false;
        terminalEmitted = false;
        terminalTurn = undefined;
        ownedKey.recordSessionEvent({
          type: 'phase',
          phase: 'claude.fork_resume_point_rejected',
        });
        getExecutionObservabilityIngest().recordSessionDiagnostic({
          version: 1,
          timestamp: new Date().toISOString(),
          kind: 'claude_fork_resume_point_rejected',
          sessionKey: key,
          projectId: opts.projectId,
          worktreeId: opts.worktreeId,
          chatId: opts.chatId,
          providerType: 'claude',
          recoveryStrategy: 'restarted',
        });
        replayBufferedPrompts = true;
        queryResult = startAttempt();
      }
    } catch (error: unknown) {
      if (!ownsSession()) return;
      terminalEmitted = true;
      terminalTurn = getForegroundTurn();
      fenceSteeringForTerminal({ type: 'error' });
      if (ownsSession()) ownedKey.markTurnIdle();
      if (
        abortController.signal.aborted ||
        (error instanceof Error && error.name === 'AbortError')
      ) {
        if (shouldEmitTerminalEvent()) {
          const terminalAdmission = emitEvent(
            {
              type: 'result',
              is_error: false,
              result: 'Session aborted',
            },
            { kind: 'no-live-session' },
          );
          if (terminalAdmission) await terminalAdmission;
        }
        clearActiveTurn();
        return;
      }
      const errorCode = getProviderErrorCode(error);
      if (terminalTurn) {
        const interruption = buildAccountProxyUsageLimitedEntry(
          {
            projectId: opts.projectId,
            worktreeId: opts.worktreeId,
            chatId: opts.chatId,
            provider: 'claude',
            detectedAt: Date.now(),
            accountProxyConnectionId,
          },
          error,
        );
        if (interruption) await recordUsageLimitedChat(interruption);
      }
      const errorAdmission = emitEvent(
        {
          type: 'error',
          error: error instanceof Error ? error.message : String(error),
          ...turnEndStateStamp(claudeQueryFailureState(error)),
          ...(errorCode === OLLAMA_SERVER_UNAVAILABLE_ERROR_CODE
            ? {
                error_code: OLLAMA_SERVER_UNAVAILABLE_ERROR_CODE,
                provider: 'ollama',
              }
            : {}),
        },
        { kind: 'no-live-session' },
      );
      if (errorAdmission) await errorAdmission;
      clearActiveTurn();
    } finally {
      stopAccountProxySwitches?.();
      closeClaudeModSurface?.();
      try {
        detachManagedDelegation();
      } finally {
        const unfinishedTurn = getForegroundTurn();
        if (
          ownsSession() &&
          shouldEmitTerminalEvent() &&
          (!terminalEmitted ||
            (unfinishedTurn !== undefined && unfinishedTurn !== terminalTurn))
        ) {
          ownedKey.markTurnIdle();
          try {
            const terminalAdmission = emitEvent(
              {
                type: 'result',
                is_error: false,
                result: 'Session ended',
              },
              { kind: 'no-live-session' },
            );
            if (terminalAdmission) await terminalAdmission;
          } catch (error) {
            logMainProcessError(
              `Failed to route Claude terminal event for ${opts.projectId}/${opts.worktreeId}/${opts.chatId}`,
              error,
            );
          }
        }
        clearActiveTurn();
        approvalSession?.dispose();
        void ambientSecrets?.dispose();
        clearClaudeModAdmissionSessionRecords(key);
        ledger.tools?.dispose();
        ownedKey.release();
      }
    }
  }
}
