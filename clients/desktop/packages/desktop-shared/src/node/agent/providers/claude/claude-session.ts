import {
  AI_CREDITS_NO_BILLING_SOURCE_EVENT_FLAG,
  AI_CREDITS_SIGN_IN_RESOLVES_EVENT_FLAG,
  refusedBillingOwner,
} from '@canopy/protocol';
import { isWatchDelegatesCompatibilityName } from '@canopy/desktop-shared/node/delegation/watch-delegates-tombstone';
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
  buildClaudeCodeGraphPreToolUseContext,
  isClaudeCodeGraphBuildToolName,
  isClaudeCodeGraphPostToolUse,
  isClaudeCodeGraphToolName,
  loadConfiguredClaudeCodeGraphSourceExtensions,
  beginClaudeCodeGraphToolCall,
  isClaudeCodeGraphOrientationCurrent,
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
  type ApprovalMode,
  type TrackedPlanData,
  type ChatModel,
  CODE_REVIEW_CHAT_PROJECT_ID,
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
import { ClaudeModSurfaceBridge } from '@canopy/desktop-shared/node/agent/providers/claude/claude-mod-surface-bridge';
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

import { buildRtkClaudeHooks } from '@canopy/execution-engine/node/rtk/claude-hooks';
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
import {
  claudeQueryFailureState,
  turnEndStateStamp,
} from '@canopy/desktop-shared/node/agent/turn-end-state';
import { assertAgentWorkerContext } from '@canopy/desktop-shared/node/lib/agent-worker-context';

const SUBAGENT_SECRET_REQUEST_DENIAL =
  'RequestSecrets, RunWithSecrets and WriteSecretsFile are not available to subagents. Use them from the main conversation instead.';

/** The Claude names of the three agent secret tools. */
const CLAUDE_SECRET_TOOL_NAMES: ReadonlySet<string> = new Set([
  CANOPY_INJECTED_TOOL_REGISTRY.request_secrets.claudeToolName,
  CANOPY_INJECTED_TOOL_REGISTRY.run_with_secrets.claudeToolName,
  CANOPY_INJECTED_TOOL_REGISTRY.write_secrets_file.claudeToolName,
]);

/** Map of session keys to their active Query refs — used by stopTaskForClaudeSession. */
const queryRefs = new Map<string, Query>();
const sessionOwners = new Map<string, symbol>();
const CLAUDE_RECEIPT_QUEUE_LIMIT = 256;
export const CLAUDE_STOP_TIMEOUT_MS = 10_000;
const CLAUDE_PICKED_MESSAGE_LIMIT = 256;

/**
 * The hosted SDK attempt hook (CAN-9909 G0-3b-2): every SDK attempt's options
 * pass through it last, before `query()`; a throw fails the attempt before
 * any CLI starts. Only the daemon agent host installs one, never main.
 */
export type HostedClaudeSdkAttempt = (options: QueryOptions) => QueryOptions;
let hostedClaudeSdkAttempt: HostedClaudeSdkAttempt | undefined;

/**
 * A hosted attempt's tool check, watched for the plan exit: the hosted host
 * answers ExitPlanMode itself, so when it ends the turn there (a deny that
 * interrupts, as main's own plan review does) the turn's result is marked as
 * the plan handoff and settles as done, not as a user interrupt.
 */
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

/** Installs the process's hosted attempt hook; a second install throws. */
export function installHostedClaudeSdkAttempt(
  hook: HostedClaudeSdkAttempt,
): void {
  if (hostedClaudeSdkAttempt)
    throw new Error('A hosted Claude SDK attempt hook is already installed.');
  hostedClaudeSdkAttempt = hook;
}

/** How long a CLI may outlive its session's query loop before it is SIGKILLed. */
const CLAUDE_CLI_EXIT_GRACE_MS = 5_000;

/**
 * Nothing reads a CLI once its session's query loop has exited, however the
 * loop ended, and the SDK's own close() and kill escalation may never have
 * run. Close its input as close() would, then SIGKILL its process group
 * through the host unless it exits within the grace.
 */
function reapClaudeCliAfterLoopExit(cli: SpawnedProcess, key: string): void {
  if (cli.exitCode !== null || (cli.signalCode ?? null) !== null) return;
  try {
    if (!cli.stdin.writableEnded) cli.stdin.end();
  } catch {
    // The host already tore stdin down; the exit or the kill below settles it.
  }
  const timer = setTimeout(() => {
    logMainProcessWarn(
      `[claude-session] Claude CLI for ${key} outlived its query loop; killing it`,
    );
    cli.kill('SIGKILL');
  }, CLAUDE_CLI_EXIT_GRACE_MS);
  timer.unref?.();
  cli.once('exit', () => clearTimeout(timer));
}

/**
 * Key-scoped bookkeeping a session's query loop performs. A session acts on it
 * only while the key is its own: see `getSessionKeyOwnership`.
 */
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
  /**
   * A wake's turn id, set when this terminal seals it (turn-state phase 40f),
   * so admission stamps the turn the terminal ended, not the tracker's next.
   */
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

/** A reply a typed steer interrupted; the steer's turn continues it (CAN-10430). */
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

/**
 * Resumed Claude sessions can flush a completed background-task notification
 * before they begin the foreground user turn. The SDK gives that side-channel
 * delivery its own zero-turn result, but the long-lived query remains active
 * and subsequently emits the foreground assistant response. Treating this as
 * terminal briefly marks the resumed session as expired in the renderer.
 */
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

/**
 * Markers the Claude CLI uses to refuse a point-in-time fork resume.
 *
 * `resumeSessionAt` is validated against the source session's main chain, so
 * an anchor the CLI cannot find (a compacted or replaced session file, or a
 * sidechain uuid) is a hard failure rather than a silent full resume: the CLI
 * emits an `error_during_execution` result whose reason lands in `errors`,
 * and the SDK iterator then throws an `Error` carrying the same text.
 * `resumeDropsTurn` is not sent today; its refusal prefix is matched here so
 * adding it later cannot reintroduce an unrecoverable turn.
 */
const CLAUDE_FORK_RESUME_POINT_REJECTION_MARKERS = [
  'No message found with message.uuid of:',
  'Resume rejected by --resume-drops-turn:',
] as const;

function containsClaudeForkResumePointRejection(text: string): boolean {
  return CLAUDE_FORK_RESUME_POINT_REJECTION_MARKERS.some((marker) =>
    text.includes(marker),
  );
}

/**
 * True for the CLI's refusal of a point-in-time fork resume, in either shape:
 * the `error_during_execution` result event, or the error the SDK iterator
 * throws for it.
 */
function isClaudeForkResumePointRejection(value: unknown): boolean {
  if (value instanceof Error) {
    return containsClaudeForkResumePointRejection(value.message);
  }
  if (typeof value === 'string') {
    return containsClaudeForkResumePointRejection(value);
  }
  if (!isRecord(value) || value.type !== 'result' || value.is_error !== true) {
    return false;
  }
  const errors: unknown[] = Array.isArray(value.errors) ? value.errors : [];
  const candidates: unknown[] = [...errors, value.result];
  return candidates.some(
    (entry) =>
      typeof entry === 'string' &&
      containsClaudeForkResumePointRejection(entry),
  );
}

/**
 * Sentinel returned by the AI Credits routing resolvers when the defensive
 * backstop fires: the resolver has already emitted a clear error and the caller
 * must abort the session instead of falling back to native provider auth.
 */
const AI_CREDITS_BACKSTOP_ABORT = 'backstop-abort';

function getProviderErrorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) {
    return undefined;
  }
  return typeof error.code === 'string' ? error.code : undefined;
}

/** Only terminal/error-bearing Claude events can interrupt account recovery. */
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

/**
 * Resolve AI Credits gateway routing for a Claude session, if active. Returns
 * the proxy env override and gateway model id to apply at session spawn,
 * `'backstop-abort'` when the backstop error was emitted and the caller must
 * not spawn the session, or `null` when routing is inactive / not a
 * Claude-harness model / no cloud context is available (in which case the
 * session uses native provider auth).
 */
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
  // Ollama sessions share the Claude-compatible SDK transport, but their
  // model registry and authentication are entirely local. Never apply Claude
  // AI Credits availability backstops to an Ollama model.
  if (opts.providerType === 'ollama') {
    return null;
  }
  const decision = await resolveAiCreditsRoutingDecision(
    opts.aiCreditsRouting,
    'claude',
    () =>
      isProviderNativelyAuthenticatedForRouting('claude', 'ai-credits-routing'),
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
  // The confirmed-logout contract behind `no-native-auth` only covers what the
  // auth probe can see, and the probe deliberately runs without the Canopy
  // Environments injector that the spawn below uses. A user who supplies their
  // own `ANTHROPIC_API_KEY` (or a Bedrock/Vertex redirect) through Environments
  // therefore reads as signed out here while having a working provider at spawn
  // time — and routing them would SUPPRESS it, since the proxy env blanks
  // `ANTHROPIC_API_KEY` and is spread after the user environment. Fall through
  // to the native spawn, which is what `off` mode did before ECW-9091. The
  // same holds for an `off`-mode sign-out (CAN-7062): the turn is not refused
  // when Environments supplies a working credential.
  if (
    (attempt?.reason === 'no-native-auth' || signedOutWithoutBillingSource) &&
    !gatewayEnforced &&
    hasUserSuppliedProviderCredential('claude', opts.projectId)
  ) {
    return null;
  }
  // `AgentSessionOptions.model` is optional. Before ECW-9091 a model-less spawn
  // in `off` mode resolved no attempt and went native; now the attempt is
  // non-null, so without a default the gateway lookup misses and the backstop
  // below aborts a session that should just work. Scope the default to the new
  // reason so `on` / `on-quota` behavior is untouched.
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
  // A gateway-only model can never be billed via a native Claude login, so it
  // must always route through the gateway — even when the attempt resolver
  // returns null (e.g. a natively-authenticated user with routing mode off who
  // selected it anyway). The picker greys such rows without credits, but the
  // session must be robust to a forced/restored selection.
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
  // Confirmed sign-out, routing mode `off`, no explicit credits choice: missing
  // native auth is not consent to spend credits, and a native spawn would only
  // fail with a raw `Please run /login` (CAN-7062). Refuse before spawn with the
  // typed `no_billing_source` error; the renderer restores the composer and the
  // No billing source banner offers the choice. This is not the runtime "credits
  // didn't cover the turn" signal, so `emitAiCreditsNoBillingSource` is not
  // raised. Gateway-only models and enforced organization routes have no native
  // path and keep routing below.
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
    // Defensive backstop: the user picked a model AI Credits can't cover. If
    // they also have no native Claude login, surface a clear error instead of
    // falling through to a raw native provider auth failure (a 401). The picker
    // (Part B) prevents this, but the global routing modes ('on'/'on-quota')
    // resolve an attempt *before* native auth is ever consulted, so a
    // reason of 'mode'/'session-override' alone does not tell us whether the
    // user can fall back to a native spawn — re-check native auth here.
    // (`gatewayOnly` is false in this branch, so `attempt` is non-null.)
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
      // Abort rather than fall through to a native spawn — that would surface a
      // second raw provider auth failure on top of this clear message.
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
  // Skip routing when the account has no usable AI-credit balance — otherwise
  // the session is pointed at the gateway only to fail with a 402 instead of
  // falling back to native provider auth.
  if (!context || !context.creditsEligible) {
    // A gateway-only model has no native path to fall back to, so a missing
    // balance must surface a clear message and abort rather than spawn a
    // session that can't be billed (which would 401/402 natively).
    if (gatewayOnly) {
      // The steady-state out-of-credits refusal, as in `codex-session.ts`:
      // stamped so the reducer marks the refused turn and the recovery
      // surface shows, and a reply wait reads it as out of credits
      // (CAN-5727).
      await emitAiCreditsNoBillingSource(emit, 'claude');
      await emit({
        type: 'error',
        // Marks the refused turn only when the balance read settled empty;
        // a failed or inconclusive read keeps the error unmarked.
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
    // No native login (that is exactly what `no-native-auth` confirms) and no
    // spendable credits: nothing can pay for this turn. Falling through would
    // spawn natively and surface a raw `Please run /login`, which names the one
    // remedy the user may not have. Abort with a message that offers both
    // (ECW-9091).
    //
    // A `mode` / `session-override` attempt resolves before native auth is
    // consulted, so it says nothing about the login on its own. Re-check it, as
    // the `!entry` branch above does: a confirmed sign-out with a settled
    // ineligible balance has nothing to pay for the turn either, and spawning
    // natively would only surface a raw `Failed to authenticate` (billing setup
    // gate, 2026-11-25). The re-check reads a status no older than a few
    // seconds, so a sign-in done outside the app is seen before refusing. An
    // authenticated or inconclusive probe (`probeFailed` reads as
    // authenticated) and a credential supplied through Environments keep the
    // native spawn. A failed or inconclusive credits read (`!context`,
    // or `creditsEligibilityKnown: false`) also keeps it: only a settled
    // ineligible balance refuses. Gateway models (Personal and organization)
    // returned above, and an account proxy route skips this resolver.
    //
    // `error_code` makes the abort machine-identifiable (same precedent as
    // `OLLAMA_SERVER_UNAVAILABLE_ERROR_CODE`). The visible remedy is
    // `NoBillingSourceBanner`, which renders from the same availability state
    // and is already on screen when this fires — the desktop transcript has no
    // error-string surface of its own.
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
      // CAN-5727: a settled empty balance marks the refused turn, so a reply
      // wait reads it as out of credits; a failed or inconclusive read, a
      // sign-in-only refusal, doesn't.
      const balanceEmpty = context !== null && context.creditsEligibilityKnown;
      if (balanceEmpty) await emitAiCreditsNoBillingSource(emit, 'claude');
      await emit({
        type: 'error',
        ...(balanceEmpty
          ? {
              [AI_CREDITS_NO_BILLING_SOURCE_EVENT_FLAG]: true,
              // Signing in to Claude runs this model too (CAN-5727).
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

/**
 * Stop a specific task within a Claude session. Called from session-manager.
 */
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
    // The CLI already reaped the task. Stopping it is a success, but no
    // terminal notification will ever arrive, so the caller must reconcile the
    // activity card itself.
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

/**
 * Stop one Claude Task subagent owned by the named root query. The caller must
 * supply the provider task id resolved from that same chat's task_started
 * notification; the UI's tool_use id is used only to ask the SDK to background
 * that exact Task call if it is still foreground.
 */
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

/**
 * What fills a Claude session's context window, by category, from the live
 * query (the data behind the CLI's /context). `summary` answers from the last
 * response's usage and local estimates, so opening the composer's usage
 * popover never makes extra token-counting API calls. Resolves `null` when
 * the chat has no live query (not started yet, or ended).
 */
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

/** An assistant message holding only tool uses Canopy already sent early. */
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
        // Under the UI-automation/E2E build, redirect the Claude SDK to the mock
        // LLM server so live chat turns are deterministic. The gate and mock
        // literals live inside the shared helper, which production builds fold
        // to `return undefined` (Doc 11).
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
    // Bind the owner of this chat's work to the context current as it starts
    // (CAN-3456); a later sidebar switch must not move it.
    captureSessionWorkOwner(opts);
    const codeGraphToolsAdvertised =
      opts.codeGraphToolsAdvertised ??
      ((opts.assistantMode ?? 'default') === 'default' &&
        !isCoworkWorkspace(opts.projectId) &&
        isCodeGraphAvailableForWorkspace(opts.projectId));
    const sessionOpts: AgentSessionOptions = {
      ...opts,
      codeGraphToolsAdvertised,
      // One live list: the approval session adds grants to it, and managed
      // delegates evaluate their approvals against it.
      sessionApprovalRules: opts.sessionApprovalRules ?? [],
    };
    const abortController = new AbortController();
    // Routing refusals wait for a turn to carry them (CAN-10866).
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
    // Ollama binds turns by queue order (no tracker), but canonical root turns
    // still need each one's start and end.
    const queueOrderLifecycleProducer = nativeClaudeSession
      ? undefined
      : getClaudeTurnLifecycleProducer(lifecycleScope);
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
      // A running turn keeps its id while uuid evidence rebinds its message.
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
    /** Returns the sealed turn's id when it is a wake: autonomous, with a cause. */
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
      // An interrupted result is an error result too; Stop decides first.
      const stopped =
        getChatTurnAuditStatus(data) === 'interrupted' ||
        (turn !== undefined &&
          stopTerminalWaiters.some((waiter) =>
            fenceTargetsTurn(waiter.fence, turn, undefined),
          ));
      // An event or peer-message wake's cause, or one held while a send could
      // still bind the turn, arrives at its result, and the reducer takes a
      // cause from a binding update, not from the turn's end.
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

    // Message queue for multi-turn communication (same pattern as Conductor)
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
    // A turn's in-flight tool calls end where its approval cards are
    // withdrawn, and stay ended for a late request until the next turn
    // starts: the routes read this signal on every call (CAN-4169).
    let turnCalls = new AbortController();
    const endTurnCalls = (): void => {
      turnCalls.abort();
    };
    let rtkEnabled = opts.rtkEnabled !== false;
    let activeTurn: QueuedClaudeMessage | undefined;
    // Transcript ownership outlives receipt ownership while a terminal admits.
    const receivedTerminalTurns = new WeakSet<QueuedClaudeMessage>();
    let pendingTurn: QueuedClaudeMessage | undefined;
    let lastCreditsFailureTurn: QueuedClaudeMessage | undefined;
    let lastCreditsFailureOwner: ClaudeCreditsTurnOwner | undefined;
    let runningTurn: RunningClaudeTurn | undefined;
    // Provider completion fences steering before durable terminal delivery
    // settles the running turn's transcript and ownership.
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
    let currentPlanMode = opts.planMode ?? false;
    let currentThinkingLevel: ThinkingLevel = opts.thinkingLevel ?? 'high';
    let currentApprovalMode: ApprovalMode = opts.approvalMode ?? 'ask';
    let planModeEnabled = opts.planMode === true;
    let currentAiCreditsRouted = false;
    let currentHostedAiCreditsRouted = false;
    // The model a user message was sent on, so a typed steer reads its turn's
    // settings only while that model is still the live one (CAN-10286).
    let typedSteerDispatch:
      | {
          readonly userMessageId: string;
          readonly model: ChatModel | undefined;
        }
      | undefined;
    let currentNativeAuthFallback = false;
    let currentGatewayRoute: ClaudeGatewayRouteIdentity | undefined;
    let gatewayTurns: ClaudeGatewayTurnTracker<QueuedClaudeMessage> | undefined;
    // Weak identity keys bound deduplication to each foreground turn without
    // retaining completed turns. Routing is captured at query launch, never
    // re-read from account preferences while consuming delayed provider events.
    const creditsRecoveryTurns = new WeakSet<ClaudeCreditsTurnOwner>();
    const creditsDiagnosticTurns = new WeakSet<ClaudeCreditsTurnOwner>();
    let uncorrelatedCreditsRecovery = false;
    let uncorrelatedCreditsDiagnostic = false;
    // Reset time from this turn's latest rejected `rate_limit_event`. Claude
    // reports it separately from the 429 that ends the turn (CAN-4200).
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
          // The host reports a real PID once; a spawn that never starts doesn't.
          if (diagnostic.kind === 'claude_process_started') onStarted?.();
        },
      });
      hostedProcesses.add(process);
      process.on('exit', (code, signal) => {
        // The cause lands on the key's entry, so it must be this instance's:
        // the owner check kills CLIs whose instance has lost the key.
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
            } catch {
              // Session-cause bookkeeping must never block provider cleanup.
            }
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
    // Teardown runs late: an aborted loop ends only once its CLI exits, and a
    // replacement may have registered under the same key by then. This
    // instance's key-scoped state is its own while it is registered, or while
    // nothing is (a successor registers before it creates any such state).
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
        // A newer Claude instance for the key, created but not yet
        // registered, may already hold the key's approvals and routes.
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
      // Chat storage group-commits, so the SDK keeps receiving events during
      // a pending admission, within a byte bound, so several of this chat's
      // commits can share one journal sync. Receipt-time signals must fit
      // beyond the host's forwarding window.
      const inFlightLimitBytes = Math.max(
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
        // A turn cleared without its result ended with its query.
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
        // Keep the phase-01 turn id stable while restoring the dispatched
        // prompt's original skill-accounting eligibility after UUID binding.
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
        } catch {
          // Diagnostics are best effort and must not suppress provider events.
        }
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

    // Author details a Ledger binding records: this session's live settings.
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

    const sendMessage = (
      text: string,
      sendOptions?: AgentSessionSendOptions,
    ): void => {
      // Refused before anything is queued: the turn names files it must read.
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
      // The CLI starts a wake turn for a finished task; a prompt that binds
      // the turn makes it a user turn instead.
      pendingWakeCause = readClaudeWakeCause(data) ?? pendingWakeCause;
      // A cron job's fire starts its turn with a command no send queued.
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
      inputDelivery.receive(data);
      managedDelegation?.observe(data, runningTurn?.id);
      // Bind the session-local turn only from UUID evidence present at receipt;
      // a queued prompt's FIFO position is not evidence that a wake consumed it.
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
      // The next prompt may already have replaced activeTurn before receipt.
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
      const receipt: ClaudeEventReceipt = {
        receivedAtMonotonicMs,
        eventTurn,
        runningTurn,
        creditsOwner,
        gatewayTurnFailure,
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
      // A wake's root terminal carries its turn id, taken when it sealed the
      // turn, so the host files the wake's own turn diff under the wake's turn
      // (turn-state phase 40f).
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
      // Held until after `onEvent(eventData)` below. Ordering is load-bearing
      // for the shapes that DO produce an anchor, because the reducer writes
      // that notice while reducing THIS same event — emitting first would find
      // no anchor at all. Two shapes qualify (CAN-1814 review round 2):
      //   - a `result` whose text `isClaudeAuthenticationFailureMessage`
      //     recognizes, which `handleClaudeResultEvent` turns into a `system`
      //     message carrying that text;
      //   - a `{ type: 'error' }` event, which `handleClaudeErrorEvent` turns
      //     into a `system` `Error: <message>` notice.
      //
      // Ordering is NOT what keeps the failure off the wrong block. The shapes
      // `classifyAgentFailure` accepts that write NO block are
      // `{ type: 'assistant', error: 'authentication_failed' }` — the assistant
      // handler returns state untouched when the event carries no content
      // blocks — and a `result` whose body is unrecognized but whose turn
      // buffered an HTTP 401 elsewhere. For those,
      // `attachAuthFailureToMessages` deliberately attaches nothing rather than
      // falling back to the newest text block — which was the user's own prompt
      // bubble (CAN-1814 review).
      let providerAuthEvent: CanopyAuthFailureEventData | null = null;
      const sideAdmissions: Promise<void>[] = [];
      const trackSideAdmission = (admission: void | Promise<void>): void => {
        if (admission) {
          withholdCreditForAdmission(admission);
          sideAdmissions.push(Promise.resolve(admission));
        }
      };
      // Every notice derived from this event names the agent it came from, so
      // a sub-agent's failure is never read as the root turn's (CAN-4629).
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
      // A proxy account's sign-in or limit is not the user's own, so it never
      // starts native account recovery (CAN-4020).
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
      // Feed the common on-quota state so any surface's next session recreates
      // through AI Credits when Claude's native quota is reached (CAN-838), and
      // surface the shared usage-limit banner on every chat surface.
      // A 429 from an AI gateway route is that gateway's rate limit or
      // balance, not Claude's quota: marking Claude's quota would steer every
      // surface to credits, and the banner would offer the wrong remedy.
      if (
        resumeReason === 'usage_limit' &&
        !isOrgGatewayRoute(currentSelectedModel) &&
        detectClaudeQuotaReached(data)
      ) {
        const resetsAt = lastClaudeRejectedResetsAt ?? resume?.resetsAt;
        markProviderQuotaReached('claude', resetsAt, startQuotaObservation());
        trackSideAdmission(
          emitAiCreditsUsageLimitReached(emitDerivedNotice, 'claude', resetsAt),
        );
        // Recorded before this event, and so before the turn ends, reaches
        // the chat: the notice reads the record again once the turn ends
        // (CAN-8413). A failed write never holds the event back.
        trackSideAdmission(
          (async (): Promise<void> => {
            const interruptedUserMessageId = activeTurn?.userMessageId;
            const detectedAt = Date.now();
            const usageResumeAccountEmail =
              peekProviderAccountIdentity('claude')?.accountEmail;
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
      // A turn's result is its last frame; its reset time never applies to a
      // later turn.
      if (isRecord(data) && data.type === 'result') {
        lastClaudeRejectedResetsAt = undefined;
      }
      if (resumeReason === 'authentication' && accountScope === 'native') {
        // A stale credential can keep the cached status at signed in while
        // every native turn fails; re-probe (deduped and rate-limited) so a
        // confirmed sign-out reaches billing readiness.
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
        // `recordSessionEvent` is session bookkeeping (lastActivityAt,
        // lastEventType, wake lock) and never reaches the renderer; `onEvent`
        // is the delivery path. Deliberately NOT also recorded: stamping
        // `lastEventType: 'canopy_auth_failure'` after a terminal `result` would
        // hide the terminal event from restore.
        if (stampedProviderAuthEvent) {
          // Stamped like every other emitted event. Only terminal events
          // consult turn ids today, but skipping the stamp is a latent trap.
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
        // An idle session has no foreground turn: Stop leaves it untouched.
        if (fence.turnId === undefined && fence.userMessageId === undefined)
          return { outcome: 'interrupted', fence };
        approvalSessionRef?.invalidatePending?.();
        endTurnCalls();

        // A query can be unavailable while the first invocation is still
        // preparing. Abort against the captured owner before withdrawing its
        // staged message, since withdrawal clears its pending projection.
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
        // A reply held for a steer is the turn's terminal for this Stop.
        steerContinuation.release();
        // Only a running root turn owes a terminal; the sweep withdraws a
        // send that has not started one.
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
        // The host loads its delegation service only once this session
        // actually enables managed child agents.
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
          // A new user turn ends the last one's calls; a steer that didn't
          // interrupt keeps the running turn's.
          if (!message.steering || turnCalls.signal.aborted) {
            turnCalls.abort();
            turnCalls = new AbortController();
          }
          if (!message.steering) {
            activeTurn = message;
            lastCreditsFailureTurn = undefined;
            lastClaudeRejectedResetsAt = undefined;
            // A new user turn resolves any prior plan-review or terminal-error
            // attention state for this chat before the next outcome is known.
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
        // The SDK reader is the only caller, so every frame here is a provider frame.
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
      );
    });
    // _runQuery settles (it catches its own startup/runtime errors) exactly
    // when the query loop has exited and its cleanup unregistered the
    // session — after that point queued messages can never be drained, even
    // though neither destroyRequested nor the abort signal was set.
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
      // The settings the running user turn applies right now: Claude applies
      // thinking changes to the live query at once, so the live values are
      // the turn's. The typed steer compares them with the turn's dispatch.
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
        // A typed steer interrupts a reply with no tool call in flight once
        // Claude has queued it, so it is answered now (CAN-10430). Only the
        // `claude` provider launches with `perTaskStopAffordance`, which keeps
        // background tasks alive through an interrupt.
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
        // destroy() sets destroyRequested; cancel() aborts the controller,
        // which permanently ends the SDK query loop and unregisters the
        // session; and a query loop that exited on its own (caught startup
        // or runtime error) unregisters the session without setting either
        // flag. In all three cases a message queued after the fact can never
        // reach the provider.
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
          // Stop ends this turn and its query, never the chat's delegations:
          // they keep running under the chat root until the user stops them.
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
        // Unblock any waiting message promise so the generator can exit
        if (waitingForMessage) {
          waitingForMessage(undefined);
          waitingForMessage = null;
        }
        // Recreate-on-next-turn waits on destroy(); do not let a replacement
        // session register under this key while the old query is still cleaning
        // up keyed session state.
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
          // This query was launched without the SDK's dangerous-skip
          // capability. The plan-mode toggle marks the session for next-turn
          // recreation, so keep the existing query in plan mode until then.
          return;
        }
        await queryRef.setPermissionMode(
          claudePermissionModeFor(currentApprovalMode, enabled),
        );
        currentPlanMode = enabled;
      },
      async setApprovalMode(mode: ApprovalMode) {
        // A newly created query already has this mode. Besides avoiding an
        // unnecessary control request, this lets fork recovery receive its
        // first prompt even if the original query rejects its resume point.
        if (mode === currentApprovalMode) return;
        const previousMode = currentApprovalMode;
        currentApprovalMode = mode;
        approvalSessionRef?.setMode(mode);
        // Leaving Full access withdraws the chat's ambient values first.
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
          // This query was not launched with the SDK's dangerous-skip
          // capability. The caller marks it for next-turn recreation; avoid
          // asking the existing query to enter an unsupported bypass mode.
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
        if (!queryRef) return;
        const invocation = await prepareInvocation(model, 'model-change');
        await queryRef.setModel(invocation.sdkModel ?? model);
        await applyCurrentThinkingFlagSettings();
      },
    };

    const lifecycleRouteSession = session;

    // Ollama shares the SDK process plumbing, but retains its existing queue
    // and cancellation behavior. Native Claude delivery controls are opt-in.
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
  ): Promise<void> {
    let terminalEmitted = false;
    let accountProxyConnectionId: string | undefined;
    /** Ends the transcript's account switch lines for this query (CAN-4021). */
    let stopAccountProxySwitches: (() => void) | undefined;
    // Opened below with the default Canopy route or the App Advisor route
    // when the Ledger exposure gate passes; fixed for this query's lifetime.
    // A holder, because the prompt generator reads it after the assignment
    // below.
    const ledger: { tools: LedgerChatToolsSession | null } = { tools: null };
    let terminalTurn: QueuedClaudeMessage | undefined;
    /**
     * The user message of the last root turn that ended in a successful
     * result, while no later turn has started: the only turn a Claude
     * `prompt_suggestion` may follow. Wakes, task notifications and cron turns
     * have no person waiting to type, so they leave it unset.
     */
    let suggestibleTurnUserMessageId: string | undefined;
    /** The turn whose plan went to review, which its result then marks. */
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
    // Full-access ambient secrets for this CLI process's own commands.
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

      // Resolve plugin selections into SDK plugin configs
      let sdkPlugins: { type: 'local'; path: string }[] = [];
      let resolvedMcpServers: Record<string, McpServerConfig> = {};
      // One overlay pass: effective selections are computed here (with all
      // overlay IO) and passed straight into resolvePlugins.
      const pluginContext = await resolveEffectiveChatPluginContext(
        opts.pluginSelections,
        opts,
        opts.applyGlobalPluginDefaults,
      );
      const effectiveSelections = pluginContext.selections;
      const settingSources = ['user', 'project', 'local'] as const;
      // Inspect the config dir the child gets: its agent env plus overrides.
      const claudeModAdmissionEnvironment = {
        environment: { runtime: 'agent' as const, workspaceId: opts.projectId },
        // A resume or fork reloads the Mods Claude wrote in that session.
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
      // The CLI's session, whose dev-mods folder holds the Mods Claude writes.
      let claudeProviderSessionId = opts.sdkSessionId;
      const claudeModSurface = new ClaudeModSurfaceBridge(
        {
          projectId: opts.projectId,
          worktreeId: opts.worktreeId,
          chatId: opts.chatId,
        },
        claudeModAdmissionContext !== undefined,
        // Init arrives on the live attempt, so the query exists by then.
        (request) => queryResult.request(request),
        (host) => queryResult.setUiHost(host),
      );
      closeClaudeModSurface = (): void => claudeModSurface.close();
      // The consent epoch when the person picked "Turn them on".
      let claudeModHotReloadAcceptedEpoch: number | undefined;
      // The CLI sends the question's block only once it is answered, but the
      // Portal attaches its card to that block: send it first, drop the copy.
      const earlyClaudeToolUseIds = new Set<string>();
      let emitEarlyClaudeEvent:
        | ((data: Record<string, unknown>) => void)
        | undefined;
      // Claude reloads those Mods as they change, so consent follows them to
      // each turn's end; admission off (no context) records nothing.
      const recordClaudeSessionModConsent = (): void => {
        const claudeConfigDir = claudeModAdmissionContext?.claudeConfigDir;
        const sessionId = claudeProviderSessionId;
        const acceptedEpoch = claudeModHotReloadAcceptedEpoch;
        if (acceptedEpoch === undefined || !claudeConfigDir || !sessionId) {
          return;
        }
        // A Disallow or the kill switch since the answer ends the consent
        // instead of being undone by it.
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

      if (
        hasAnySelections(effectiveSelections) ||
        opts.packageOverlay ||
        claudeModAdmissionContext !== undefined
      ) {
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
          // eslint-disable-next-line no-console
          console.error('[plugin-resolver] Failed to resolve plugins:', err);
          if (claudeModAdmissionContext) {
            // Without the resolver's decision, launch with no selected
            // plugins and still turn off unadmitted ambient Mods.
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
      }
      replaceClaudeModAdmissionSessionRecords(
        key,
        claudeModAdmission?.skippedMods ?? [],
      );

      // A point-in-time fork of a chat taken mid tool call resumes at an
      // assistant entry whose calls are still open; its first prompt must
      // answer them or the provider rejects the dangling tool_use.
      // Only a well-formed forked resume ends on those calls; a runtime
      // rejection strips these blocks from the replayed fresh prompt.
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
      // A new native conversation with no stored history starts by replaying
      // the chat's earlier turns, once, ahead of its first normal message.
      let historyRecoveryPending = opts.nativeHistory !== undefined;
      // Async generator for multi-turn prompts (same pattern as Conductor claudeHandler.ts:1164-1196)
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
              // Session destroyed
              return;
            }

            const inventory = await loadCachedInventory().catch(() => null);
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
            // Claude reports a steer's lifecycle under the UUID it was sent
            // with, and input delivery knows it only by its attempt id, so a
            // delegate's steered message keeps that id, not its delivery id.
            const deliveryUuid = queuedMessage.steering
              ? queuedMessage.submissionId
              : (managedDelegation?.parent.nativeMessageUuid(
                  queuedMessage.userMessageId,
                ) ?? queuedMessage.submissionId);
            // A normal turn starts with a bounded hint when entries assigned
            // to this chat changed since it last looked.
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

      // A point-in-time fork resume can be refused by the CLI, and the only
      // safe recovery is a second fresh `query()` with no source-session
      // resume fields. `promptInput`
      // is a single live generator over the message queue, so the prompt it
      // already handed to the failed attempt would otherwise be lost: buffer
      // yielded ordinary prompts and replay them into the retry in order. `next()` is
      // driven manually rather than with `for await` so tearing down an
      // attempt's wrapper never closes the shared generator underneath it.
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
              // The fresh retry has no source calls to answer.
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
            // A failed SDK iterator can leave its prompt wrapper parked on an
            // eager pull. Reuse that exact pull in the retry so a later user
            // message cannot be consumed by the abandoned wrapper.
            const next = await nextSharedPrompt();
            if (next.done === true) return;
            const claimHandoff = stagedHandoffs.get(next.value);
            if (claimHandoff) {
              if (promptAttempt !== currentPromptAttempt) return;
              if (!claimHandoff()) continue;
            } else if (
              forkResumePointRequested &&
              !forkResumePointAccepted &&
              !forkResumePointRejected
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
      // A supplied point-in-time anchor is part of the fork's context-safety
      // contract. If it is malformed, fail closed before the first query;
      // treating it like an absent anchor would resume the full source session
      // and expose turns the fork deliberately discarded.
      let forkResumePointRejected = Boolean(
        opts.sdkSessionId &&
        opts.claudeForkSession &&
        opts.claudeForkResumeAt !== undefined &&
        !isClaudeChainUuid(opts.claudeForkResumeAt),
      );
      let forkResumePointAccepted = false;

      const isCodeReview = opts.projectId === CODE_REVIEW_CHAT_PROJECT_ID;
      // The one declaration for this session's routes, approval session and
      // native check (CAN-10162 C4): only the pipeline editor has no tab.
      const chatTurn = opts.assistantMode !== 'pipeline-editor';
      const useHttpCanopyMcp =
        opts.assistantMode === 'app-advisor'
          ? Boolean(opts.appAdvisorRuntime)
          : opts.assistantMode === 'pipeline-editor'
            ? Boolean(opts.pipelineEditorRuntime)
            : true;
      const canopyMcpServers: Record<string, McpServerConfig> = {};
      // Every server this session can call, which a flattened MCP tool name
      // is resolved against before it is approved (CAN-10319).
      const sessionMcpServers = new ClaudeSessionMcpServers(() => [
        ...Object.keys(resolvedMcpServers),
        ...Object.keys(canopyMcpServers),
      ]);
      let mcpStatusQuery: Query | undefined;
      if (opts.assistantMode === 'app-advisor' && opts.appAdvisorRuntime) {
        // The Work Entry this session started in: the Ledger stays bound to
        // it, whatever entry the App Advisor window selects later. The gate
        // runs once per session, and each call re-checks the flag and the
        // "Agents add to the Feed" setting.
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
                // App Advisor advertises the Ledger tools under its own names.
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
          // A chat tab's own turns: the Bot mode gate reads them (CAN-10162 C4).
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
          // The pipeline editor's assistant has no chat tab.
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
        // The exposure gate runs once per session: a session keeps the
        // Ledger tools it started with, and each call re-checks the flag and
        // the "Agents add to the Feed" setting.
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
          // A chat tab's own turns: the Bot mode gate reads them (CAN-10162 C4).
          chatTurn,
          interfaceTools: opts.interfaceTools ?? [],
          assistantMode: 'default',
          toolSurface: isCoworkWorkspace(opts.projectId)
            ? 'native-sdk-standalone'
            : 'native-sdk',
          // CAN-8019: the automation turn's republish context.
          ...artifactRepublishRuntimeFields(opts),
          // RequestSecrets: interactive root chats only (a background run
          // carries an executionContext).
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
          ...(isCodeReview
            ? {
                isCodeReview: true,
              }
            : {}),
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

      // Permission bypass: this desktop assistant runs in a user-selected
      // worktree where the user explicitly chose to start an agent. The agent
      // operates under the user's OS-level permissions (same as running a
      // terminal command). Restricting SDK permissions here would only add
      // friction without improving security, since Electron already runs with
      // full user privileges. Prompt-injection mitigations should be addressed
      // at the SDK/model layer, not by re-prompting the user for each tool call.
      const rtkBinaryPath = getBundledRtkBinaryPath();
      // Always call the async resolver; it returns `null` fast on the common
      // native path (one cached auth read after warm, no cloud I/O). It
      // consults per-session override, the global mode + per-provider quota
      // state, and finally native-auth presence, so routing applies to every
      // chat surface — not just ones that thread per-tab routing state.
      // The account proxy the user turned on for this device goes first. Only
      // AI Credits chosen for this chat or for every session, Ollama, an
      // organization gateway, or a model only AI Credits serves skip it
      // (CAN-4020, CAN-4090).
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
      // A refusal reaches the turn it refuses, after the dispatch has sent it
      // (CAN-10866): never an untagged terminal that closes the run first.
      const aiCreditsRouting = accountProxyRoute
        ? null
        : await resolveRoutingForQueuedPrompt(
            (emit) => resolveClaudeAiCreditsRouting(opts, emit, key),
            {
              abort: AI_CREDITS_BACKSTOP_ABORT,
              emit: (data) => emitEvent(data),
              firstPrompt,
              failureEvent: (error) => ({
                type: 'error',
                error: error instanceof Error ? error.message : String(error),
                ...turnEndStateStamp(claudeQueryFailureState(error)),
              }),
            },
          );
      if (aiCreditsRouting === PRE_SPAWN_SESSION_CLOSED) return;
      if (aiCreditsRouting === AI_CREDITS_BACKSTOP_ABORT) {
        // The resolver already emitted a clear error explaining why this model
        // can't run. Do not spawn the native session — it would emit a second
        // raw provider auth failure on top of the backstop message (CAN-838).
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
      // Clamp against the metadata for the route that will actually execute
      // this session. Live gateway levels can differ from the native model.
      const thinkingLevel = clampThinkingLevelForModel(
        opts.thinkingLevel ?? 'high',
        opts.model,
        'claude',
        aiCreditsRouted,
      );
      const thinkingOptions = buildClaudeThinkingOptions(thinkingLevel);
      // Local memory is opt-in; only an enabled preference suppresses
      // harness-native auto-memory on this launch (CAN-1969).
      const localMemoryEnabled = await readLocalMemoryEnabledPreference();
      // Authoritatively tell the renderer whether this session is routing, so
      // the shared status banner is correct on every surface (CAN-838).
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
      // Full access in an interactive root Claude chat: the chat's secrets
      // reach the commands this process runs through a value-free
      // `CLAUDE_ENV_FILE` stub (agent-secrets/ambient-env.ts).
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
        // AI Credits gateway proxy env wins over native provider auth for this
        // session when fallback routing is active (CAN-838).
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
      // `approvalSession` is declared with `let` outside the `try` block (so
      // the `finally` block below can dispose it), which means TypeScript
      // cannot narrow it to non-`undefined` inside the `canUseTool` closure
      // created further down. Capture it in a `const` here instead.
      const approvalSessionHandle = approvalSession;

      // Claude can enforce one invocation through both `canUseTool` and the
      // authoritative PreToolUse hook. Newer CLI builds call both seams for
      // the same tool-use id; treating them as separate checks makes an
      // "Allow once" decision prompt twice. Share the first result while
      // failing closed if the host ever reuses an id for different input.
      const approvalResultsByToolUseId = new Map<
        string,
        {
          toolName: string;
          input: Record<string, unknown>;
          result: Promise<PermissionResult>;
        }
      >();

      /**
       * An ambient Slack turn's tool gate (CAN-9801), before any mode: only
       * the turn's read-only Orchestrator tools run; null allows the call on
       * to the ordinary checks.
       */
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
      /**
       * Bot modes (CAN-10155): what a Bot chat's mode allows, read for this
       * call before any approval mode. Null at once for other chats. The
       * tool use's id lets a held call become an approval request
       * (CAN-10415).
       */
      const botModeDenial = (
        toolName: string,
        toolInput: unknown,
        toolUseId: string | undefined,
      ): Promise<string | null> | null =>
        botModeToolRefusal(
          {
            projectId: opts.projectId,
            worktreeId: opts.worktreeId,
            chatId: opts.chatId,
            chatTurn,
            cwd: opts.cwd,
            ...(toolUseId === undefined ? {} : { toolUseId }),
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
        );
        if (modeDenial !== null)
          return { behavior: 'deny', message: modeDenial };
        // Native subagents don't get the secret tools in v1 (CONTRACTS.md §5).
        if (
          authorizationOptions.agentID &&
          CLAUDE_SECRET_TOOL_NAMES.has(toolName)
        ) {
          return { behavior: 'deny', message: SUBAGENT_SECRET_REQUEST_DENIAL };
        }
        // The secret request form is not an approval: it needs the person in
        // every mode, so a tool approval card before it would only ask twice.
        // RunWithSecrets and WriteSecretsFile raise their own approval, which
        // names the command or file and the secrets and which no saved rule
        // answers (CONTRACTS.md §5). The router refuses the calls when the
        // session does not offer secret requests.
        if (CLAUDE_SECRET_TOOL_NAMES.has(toolName)) {
          return { behavior: 'allow' };
        }
        // Native Plan mode may still call this fallback after the hook. Honor
        // Full Access before parsing policy requirements, as the hook does.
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
          // The App Advisor runtime resolves the selected worktree and performs
          // the command approval there. A provider-level MCP approval here is
          // both less specific and would prompt a second time.
          return { behavior: 'allow' };
        }
        const approval = approvalCheckForClaudeTool(toolName, input, opts.cwd, {
          mcpServers: await sessionMcpServers.forTool(
            toolName,
            mcpStatusQuery,
            authorizationOptions.signal,
          ),
        });
        if (approval.failClosedReason) {
          return {
            behavior: 'deny',
            message: approval.failClosedReason,
          };
        }
        const invalidateOnAbort = (): void => {
          approvalSessionHandle.invalidatePending?.();
        };
        const { signal } = authorizationOptions;
        if (signal?.aborted) {
          invalidateOnAbort();
          return {
            behavior: 'deny',
            message: APPROVAL_CANCELLED_MESSAGE,
          };
        }
        signal?.addEventListener('abort', invalidateOnAbort, { once: true });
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
          // The mode may have been lowered while the card was open.
          const afterCard = await botModeDenial(
            toolName,
            input,
            authorizationOptions.toolUseID,
          );
          return afterCard === null
            ? { behavior: 'allow' }
            : { behavior: 'deny', message: afterCard };
        } catch {
          return {
            behavior: 'deny',
            message: APPROVAL_CHECK_FAILED_MESSAGE,
          };
        } finally {
          signal?.removeEventListener('abort', invalidateOnAbort);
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

      // Claude's question about the Mods it writes in this session goes to the
      // person as a chat question (decision 65); "Turn them on" is consent.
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
          return authorizeClaudeToolOnce(toolName, input, {
            title: canUseToolOptions.title,
            toolUseID: canUseToolOptions.toolUseID,
            agentID: canUseToolOptions.agentID,
            signal: canUseToolOptions.signal,
          });
        }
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
          } catch {
            // Non-fatal: still fire plan:exit-request without planId
          }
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
        // A plan awaiting review is blocked on a human exactly like an approval
        // prompt, and is one of the signals that previously never left the
        // desktop. Cleared when the chat's next turn starts (the user approved,
        // rejected, or kept iterating).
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
        // Before every mode, Full Access and Plan mode included (CAN-9801).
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
        // A main-thread tool call proves a root turn is running even when the
        // query loop has not read its init yet. Start it before the per-turn
        // skill and Code Graph state below is read.
        if (input.agent_id === undefined) ensureRunningTurnForToolCall();
        // Bot modes (CAN-10155): before Plan mode and Full Access.
        const modeDenial = await botModeDenial(
          input.tool_name,
          input.tool_input,
          toolUseID ?? input.tool_use_id,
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
            const inventory = await loadCachedInventory().catch(() => null);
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
        // Full access skips authorizeClaudeTool, so subagents are refused here.
        if (input.agent_id && CLAUDE_SECRET_TOOL_NAMES.has(input.tool_name)) {
          return {
            hookSpecificOutput: {
              hookEventName: 'PreToolUse',
              permissionDecision: 'deny',
              permissionDecisionReason: SUBAGENT_SECRET_REQUEST_DENIAL,
            },
          };
        }
        // A file WriteSecretsFile wrote holds secret values: a Read of it, or
        // a Grep naming it, is sent to RunWithSecrets instead, in every mode.
        // A nudge only: a shell command or a wider search still reads it, as
        // the tool's warning says.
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
        // Also before a first build, which must orient later turns.
        if (graphCallId && isClaudeCodeGraphToolName(input.tool_name)) {
          await beginClaudeCodeGraphToolCall(
            graphScope,
            graphCallId,
            input.tool_name,
          );
        }
        const steeringContext = buildClaudeCodeGraphPreToolUseContext({
          toolName: input.tool_name,
          toolInput: input.tool_input,
          cwd: opts.cwd,
          graphAvailable: codeGraphAvailableThisTurn,
          customSourceExtensions: codeGraphCustomSourceExtensionsThisTurn,
        });
        const additionalContext =
          steeringContext &&
          !(await isClaudeCodeGraphOrientationCurrent(graphScope))
            ? steeringContext
            : undefined;
        const advisoryContext =
          additionalContext && codeGraphOrientationBlockedThisTurn
            ? additionalContext
            : undefined;
        if (additionalContext && !advisoryContext) {
          return {
            hookSpecificOutput: {
              hookEventName: 'PreToolUse',
              permissionDecision: 'deny',
              permissionDecisionReason: additionalContext,
              additionalContext,
            },
          };
        }
        // Plan mode's explicit bookkeeping exception: Ledger calls follow the
        // ordinary approval policy, never a Plan mode denial, and carry a
        // reminder that they grant no edits or execution.
        const bookkeepingContext =
          isPlanModeEnabled() &&
          isClaudePlanModeBookkeepingTool(input.tool_name)
            ? CLAUDE_PLAN_MODE_BOOKKEEPING_CONTEXT
            : undefined;
        if (getApprovalMode() === 'full-access') {
          if (isPlanModeEnabled()) {
            // Keep the native planning workflow without letting its permission
            // classifier override the user's Full Access policy.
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

      // Session crons fire turns from inside the CLI process; the idle release
      // keeps a session that has any.
      const sessionCronHook = (input: HookInput): Promise<HookJSONOutput> => {
        recordClaudeSessionCronHookInput(key, input);
        return Promise.resolve({ continue: true });
      };

      const rtkHooks = buildRtkClaudeHooks({
        rtkBinaryPath,
        env: sdkEnv,
        isEnabled: isRtkEnabled,
      });

      // The Ledger block rides with this session's prompt only while its
      // Ledger tools are exposed.
      const systemPromptAppend = [
        opts.systemPromptAppend,
        managedDelegation?.systemPromptGuidance,
        ledger.tools?.systemPrompt(),
      ]
        .filter(Boolean)
        .join('\n\n');

      // Merge approval fallback and thinking settings (Ultra sets
      // `ultracode`) before applying native-memory suppression so none
      // of the independently owned settings overwrite another.
      const nativeMemoryOptions = claudeNativeMemoryOptions(
        localMemoryEnabled,
        {
          ...thinkingOptions.settings,
          // Claude applies settings-file env after its launch environment.
          // Pin the selected proxy at the flag tier so ambient provider
          // defaults cannot replace its broker URL or authentication.
          ...(accountProxyRoute ? { env: accountProxyRoute.env } : {}),
          // Native deny rules hold in every mode, Full access included: no
          // chat's file tools read or write any chat's ambient secrets
          // (agent-secrets/ambient-env.ts). This chat's own CLI still runs
          // its CLAUDE_ENV_FILE, which is not a tool call.
          permissions: {
            deny: ambientSecretDenyRules(),
            ...(approvalMode !== 'full-access' ? { ask: ['*'] } : {}),
          },
          // Claude Code 2.1.310+ gives Plan mode auto-mode semantics by
          // default, where its classifier decides and hooks cannot approve.
          // The session's approval mode stays authoritative while planning.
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
      // Read once for this CLI process: the option is a launch flag, so an
      // open chat follows a settings change once its session restarts.
      const promptSuggestionsEnabled =
        invocation.providerType === 'claude' &&
        (await readPromptSuggestionsEnabled());

      const buildSdkOptions = (attempt: symbol): QueryOptions => ({
        ...(claudeMaxTurns === null ? {} : { maxTurns: claudeMaxTurns }),
        cwd: opts.cwd,
        abortController,
        pathToClaudeCodeExecutable: getBundledClaudeBinaryPath(),
        spawnClaudeCodeProcess: (options): SpawnedProcess => {
          // Snapshot this process’s facts now; publish only after its real
          // PID arrives. Strict discovery/helper queries never enter this path.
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
        // Its suggestion arrives after the turn's `result`.
        ...(promptSuggestionsEnabled ? { promptSuggestions: true } : {}),
        systemPrompt: {
          type: 'preset',
          preset: 'claude_code',
          ...(systemPromptAppend ? { append: systemPromptAppend } : {}),
        },
        // The authoritative PreToolUse hook evaluates governed tools before
        // native permission classification, so project instructions can remain
        // available without letting repository allowlists bypass Canopy policy.
        settingSources: ['user', 'project', 'local'],
        // Keep the native permission callback as an independent enforcement
        // path if repository settings disable hooks. Policy-tier `ask` rules
        // outrank repository allowlists while still letting `canUseTool` return
        // the Canopy decision without showing a second prompt; full access uses
        // a non-matching managed deny to keep Claude's plugin guard ahead of
        // user-installed Mod approval.
        ...(approvalMode !== 'full-access'
          ? {
              managedSettings: {
                permissions: { ask: ['*'] },
              },
              // An administrator-managed tier may deliberately drop parent
              // managed settings. Keep the native guard in the highest-
              // priority user-controlled tier as a fallback against repository
              // allowlists; administrator policy remains authoritative.
            }
          : { managedSettings: claudeManagedSettingsGuard() }),
        ...thinkingOptions,
        ...nativeMemoryOptions,
        ...(claudeModAdmission && admittedSdkSettings
          ? { settings: admittedSdkSettings }
          : {}),
        ...(routedSdkModel ? { model: routedSdkModel } : {}),
        // Workflow assistant sessions write no native transcript, so there is
        // nothing to resume; their history is replayed from the Canopy chat.
        ...(opts.nativeHistory ? { persistSession: false } : {}),
        ...(opts.sdkSessionId && !opts.nativeHistory && !forkResumePointRejected
          ? { resume: opts.sdkSessionId }
          : {}),
        ...(opts.sdkSessionId &&
        opts.claudeForkSession &&
        !forkResumePointRejected
          ? { forkSession: true }
          : {}),
        // Point-in-time fork: resume only the chain entries the forked
        // transcript kept. Meaningless without `resume` + `forkSession`, and
        // the CLI hard-errors on an id it cannot find on the main chain, so
        // it is only ever sent alongside both.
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
                        // Only this host-minted binding may extend already checked
                        // arguments. Do not strip arbitrary correlation fields in
                        // canUseTool: changed model arguments must still fail closed.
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
        // Replace app-owned tools and disable native subagents for managed parents.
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

      // Bounded one-shot recovery for a point-in-time fork whose anchor the
      // CLI cannot find on the source chain (a compacted or replaced session
      // file). That refusal is a hard error — the CLI emits an
      // `error_during_execution` result carrying the reason in `errors` and
      // the SDK iterator then throws — so without this the whole turn fails.
      // We swallow that one result, retry once with genuinely fresh model
      // context, and record the fallback in session diagnostics. Never a
      // second retry: the refusal is deterministic.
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
        // A new process attaches its Mod surface again at its first init.
        claudeModSurface.restart();
        // Every attempt starts a fresh CLI process, which owns no background
        // tasks yet. The SDK emits no `background_tasks_changed` at startup,
        // and `system`/`init` arrives every turn, so this process boundary is
        // the authoritative point at which to clear the prior live set.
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
                  if (!forkResumeRetryPending)
                    fenceSteeringForTerminal({ type: 'error' });
                  break;
                }
                if (abortController.signal.aborted) stopReader();
                if (readerStopped) break;
                const data: unknown = structuredClone(next.value);
                if (!isRecord(data)) continue;
                if (isEarlyClaudeToolUseCopy(data, earlyClaudeToolUseIds)) {
                  continue;
                }
                // A Mod's surface messages never reach the transcript,
                // whatever the flags; the bridge draws the ones it may.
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
                  // Init is sent again for each turn. Only this process’s first
                  // root init may refine its own (unknown) launch fact.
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
                  // The commands Mods register as the session starts reach
                  // the chat's menu only from here.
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
                  // The SDK reports the interrupt that hands a plan to review
                  // as an aborted tool call; mark it before its receipt ends
                  // the turn, so the turn settles as done.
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
                // Resumed task notifications are side channels, not root terminals.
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
                // Shown only by the composer, never written to the transcript.
                const turnUserMessageId = suggestibleTurnUserMessageId;
                suggestibleTurnUserMessageId = undefined;
                if (
                  turnUserMessageId !== undefined &&
                  getForegroundTurn() === undefined &&
                  messageQueue.length === 0
                ) {
                  // Fire and forget, never unhandled: a host that shows no
                  // suggestions may refuse it.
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
            // SDK exit follows every event the reader already received.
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
            !canRetryWithoutForkResumePoint() ||
            !(forkResumeRetryPending || isClaudeForkResumePointRejection(error))
          ) {
            throw error;
          }
          forkResumeRetryPending = true;
        } finally {
          if (invocationProvider === 'claude') {
            getExecutionObservabilityIngest().endClaudeQuery(
              observabilityQueryId,
            );
          }
        }
        // A cancelled turn is not recovered: the outer catch owns the abort
        // shape, and a retry would only race the teardown it is part of.
        if (
          !(canRetryWithoutForkResumePoint() && forkResumeRetryPending) ||
          abortController.signal.aborted
        ) {
          break;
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
      // The SDK surfaces a user-initiated abort in more than one shape: a
      // DOMException-style AbortError, or a plain Error('Operation aborted')
      // thrown by the transport when a write lands after abort() (its abort
      // error class extends Error without overriding `name`, so a `name`
      // check alone misses it). Treat any error raised while our own abort
      // signal is set as a clean cancellation, emitting a result so the
      // renderer closes the turn timer, resets status, and flushes queued
      // messages instead of surfacing a spurious error.
      if (
        abortController.signal.aborted ||
        (error instanceof Error && error.name === 'AbortError')
      ) {
        // Replacing or unloading an idle session must not emit an uncorrelated
        // terminal event into the chat. The renderer may already have opened
        // the replacement turn's optimistic timer, and an idle teardown has no
        // active user-message id with which to distinguish its result from that
        // newer turn. Active-turn destroys still emit the normal correlated
        // cancellation so their timer closes.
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
      // An iterator rejection is also a settled root failure. Preserve quota
      // recovery without admitting child errors or advance limit notices.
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
        // The query loop is gone; the chat's delegations outlive it.
        detachManagedDelegation();
      } finally {
        // Current foreground ownership is the completion authority. A terminal
        // clears that ownership immediately; if a later queued turn is still
        // pending when this reused SDK query exits, it remains owned and needs
        // its own correlated safety-net terminal regardless of what an earlier
        // turn emitted.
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
