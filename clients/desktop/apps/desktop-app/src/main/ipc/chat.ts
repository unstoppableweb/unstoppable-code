import { codexPersistentPromptText } from '@canopy/protocol/remote-control';
import { isCodexPersistentSendRoute } from '../lib/codex-persistent-route';
import {
  admitCodexPersistentPrompt,
  assertPersistentPromptDispatch,
  isPersistentComposerPrompt,
  persistentPromptProof,
} from '../model-routing/codex-persistent-prompt';
import { PersistentSettingsRefusal } from '../model-routing/codex-persistent-settings';
import {
  hasPersistentEffort,
  LegacyEffortRefusal,
  LEGACY_PERSISTENT_EFFORT_REFUSAL,
} from '../remote-control/host/persistent-effort-compatibility';
import {
  classifyTurnSource,
  isDirectChatTurn,
} from '@canopy/desktop-shared/lib/input-request-kind';
import { classifyError } from '@canopy/protocol/app-errors/classification';
import { assertNotLegacyPipelineEditorScope } from '../lib/legacy-pipeline-editor-scope';
import { hasLiveClaudeTerminalTurn } from '../lib/terminal-driven-chat';
import { turnAccountResolution } from '@canopy/core-runtime/node/agent/session';
import { prepareRootMigrationChatNotice } from '../lib/root-migration-chat-notice';
import { agentProcessIdleTimeoutMinutes } from '@canopy/desktop-shared/lib/agent-idle-timeout';
import { AgentModelSelectionError } from '@canopy/execution-engine/lib/agent-model-selection';
import {
  assertAgentModelAdmission,
  pinInheritingAgentToDestination,
} from '../agents/agent-default-model';
import { assertCoworkChatRootPresent } from '../lib/cowork-folder-guard';
import { committedSelectionsStillStored } from './committed-plugin-selections';
import { chatVisualsPromptEligible } from '../lib/chat-visuals-feature-flag';
import { DELEGATION_NOTICE_KIND } from '@canopy/agent-actions';
import {
  resolveChatModelChangeHarness,
  supportsChatHarnessChoice,
} from '@canopy/desktop-shared/lib/chat-model-selection';
import { isOpenCodeRuntimeAvailable } from '../opencode/runtime-availability';
import { assertOpenCodeSelectionAvailable } from '../opencode/selection';
import { assertCopilotModelAvailable } from '../copilot/connection';
import { isCopilotRuntimeAvailable } from '../copilot/runtime-availability';
import { TurnAuthPreflightBlockedError } from '../lib/auth-preflight-error';
import {
  buildTrustedUserPromptEvent,
  retryableAcceptance,
} from '../lib/chat-trusted-user-prompt';
import { claudeContinuationSession } from '../lib/claude-fork-continuation';
import {
  getOrCreateRoutedSession,
  getTurnRootAcceptance,
  isOwnedDelegationEvent,
} from '@canopy/core-runtime/node/agent/session';
import { windowAgentInterfacePort } from '../agent-host-adapters/window-agent-interface-port';
import {
  beginChatTurnRun,
  deferredReloadEventNamespace,
  findWorkerRoot,
  TurnWorkerUnavailableError,
  type ChatTurnRunHandle,
} from '../agent-runs/turn-runs';
import { withEffectiveAiCreditsRouting } from '../agents/effective-ai-credits-routing';
import { requestAppAdvisorPresentation } from '../app-advisor/advisor-presentation';
import { randomUUID } from 'node:crypto';
import {
  logMainProcessError,
  logMainProcessWarn,
} from '../lib/main-process-logging';
import { isModelBlockedByStoredPolicy } from '../lib/model-policy-state';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import type { BrowserWindow, IpcMainInvokeEvent } from 'electron';
import { markLocalPersonBotMessage } from '../bots/memory-session';
import { resolvePresentationSource } from '@canopy/desktop-shared/node/lib/presentation-state';
import { BRAND } from '@canopy/brand/current';
import { registerIpcHandler } from './register';
import { noteChatDriver } from '../remote-control/host/chat-drivers';
import {
  isRemoteBridgeSender,
  remoteBridgeCommitGuard,
  remoteBridgeHasLegacyEffort,
  remoteBridgeHoldOwner,
  remoteBridgeIsFullControl,
  remoteBridgeIsOneWindow,
  remoteBridgeReadsSendRefusal,
  resolveRemoteBridgeSender,
} from '../remote-control/host/bridge-window';
import { remoteBridgeSenderLabel } from '../remote-control/host/remote-sender-label';
import { parseAgentRouteModelId } from '@canopy/protocol/agents';
import {
  chatTabHasStarted,
  REMOTE_SEND_PROVIDER_REFUSAL,
  REMOTE_SEND_READ_REFUSAL,
  remoteAutoTurnOnRefusal,
} from '../lib/remote-chat-settings';
import type { WindowAccessors } from './index';
import {
  IPC_CHANNELS,
  APP_ADVISOR_PROJECT_ID,
  CODE_REVIEW_CHAT_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  CANOPY_ACCEPTED_CLAIMS_CHAT_START_FIELD,
  CANOPY_ACCEPTED_STAGED_PROMPT_FIELD,
  CANOPY_USER_PROMPT_ACCEPTED_EVENT_TYPE,
  GLOBAL_INSTRUCTIONS_SNAPSHOT_EVENT_TYPE,
  PIPELINE_EDITOR_PROJECT_ID,
  PIPELINE_EDITOR_WORKTREE_ID,
  isPipelineEditorTurnTarget,
  STANDALONE_CHAT_PROJECT_ID,
  getExecutionHarnessForModel,
  getModelDisplayName,
  getModelSource,
  getChatHarnessOptions,
  isInheritingAgentModel,
  canSwitchProviderInPlace,
  getProviderForChatModel,
  getProviderForModel,
  inferLegacyExecutionHarness,
  isAgentModel,
  isTerminalBackedInterfaceMode,
  normalizeThinkingForProvider,
  resolveModelAlias,
  resolveProviderModelConfig,
  resolveKnownModel,
  requireProviderForModel,
  type AgentModelConfig,
  type ChatTabSettingsPatch,
  type AgentProviderType,
  type ApprovalMode,
  type ChatActiveSessionInfo,
  type ChatActiveSessions,
  type ChatInterfaceMode,
  type ChatModel,
  isPipelineEditorChatScope,
} from '@canopy/desktop-shared/types';
import { codexServiceTierForModelConfig } from '@canopy/execution-engine/lib/codex-model-config';
import { buildModelConfigInput } from '@canopy/desktop-shared/node/lib/model-config-input';
import {
  admittedQuickTurnModel,
  applyQuickTurnModel,
  applyQuickTurnThinking,
  quickTurnModelConfig,
} from '../lib/quick-turn-model-config';
import {
  applyAgentSessionCodexSpeed,
  codexSpeedFastMode,
  codexSpeedFromFastMode,
  CodexSpeedUnsupportedError,
  isCodexSpeed,
} from '@canopy/execution-engine/lib/codex-speed';
import {
  appendUserOverallPreferencesBlock,
  buildUserOverallPreferencesBlock,
} from '@canopy/execution-engine/lib/global-instructions';
import {
  needsOwnerGatewayModelId,
  type CodexReasoningProviderType,
} from '@canopy/execution-engine/lib/gateway-model-availability';
import type { PersistedChatDispatchMetadata } from '../lib/chat-tabs-reader';
import type {
  CancelQueuedHookChatRequest,
  CancelQueuedHookChatResponse,
  ChatSendMessageRequest,
  ChatSendMessageResult,
  ChatCancelIpcRequest,
  ChatCancelRequest,
  ChatContextUsageBreakdown,
  ChatContextUsageRequest,
  ChatCancelResult,
  ChatResumeStoppedTurnRequest,
  ChatResumeStoppedTurnResult,
  ChatQueueEditRequest,
  ChatQueueEntryRequest,
  ChatQueueForceRequest,
  ChatQueueSetEditLockRequest,
  ChatQueueSnapshotRequest,
  ChatQueueUpdatedEvent,
  ChatResetToPointRequest,
  ChatResetToPointResponse,
  ForceQueuedHookChatRequest,
  ForceQueuedHookChatResponse,
  SetQueuedHookChatInterfaceModeRequest,
  SetQueuedHookChatInterfaceModeResponse,
  ChatLoadTabsRequest,
  ChatUpdatePluginsRequest,
  ChatUpdatePluginsResponse,
  CodexFastModeToggleRequest,
  ForkCodexThreadRequest,
  ForkCodexThreadResponse,
  GenerateHandoffSummaryRequest,
  GenerateHandoffSummaryResponse,
  HandoffSummaryKind,
  AgentAuditLinkTarget,
  McpAnswerUserRequest,
  McpAnswerUserResponse,
  McpDismissUserRequest,
  PersistedChatTab,
  PlanExitApproveRequest,
  PlanExitDenyRequest,
  PlanModeToggleRequest,
  PlanFileInstructionPurpose,
  PreparePlanFileSystemInstructionRequest,
  PreparePlanFileSystemInstructionResponse,
  ThinkingLevelToggleRequest,
  ModelChangeRequest,
  DeferredToolsReloadCancelRequest,
  DeferredToolsReloadAck,
} from '@canopy/desktop-shared/types';
import {
  chatSurfaceUsesGlobalPluginDefaults,
  normalizePluginSelectionTombstones,
} from '@canopy/desktop-shared/lib/effective-plugin-selections';
import { normalizePluginSelections } from '@canopy/execution-engine/lib/plugin-selections-normalization';
import { projectDefaultsChangedSince } from '../plugins/picker-defaults-base';
import {
  resolveWorktreeCwd,
  resolveWorktreeTargetIds,
} from '../lib/resolve-worktree';
import { describeTurnAuthRefusal } from '../lib/auth-preflight';
import { isModelGatewayRefusal } from '../lib/model-gateway-refusal';
import {
  backgroundServiceRefusalMessage,
  currentSecurityPolicy,
  assertBackgroundServiceReachable,
  isRefusedBeforeSave,
} from '../agent-runs/background-service-refusal';
import { assertTurnModelGatewayRoute } from '../lib/model-gateway-turn';
import { clearUsageLimitedChat } from '../lib/usage-limited-chats-registry';
import { getWorkspaceType, isCoworkWorkspace } from '../lib/workspace-registry';
import { checkModelGatewayRoute } from '../lib/model-gateway-state';
import { isCursorRuntimeAvailable } from '../cursor/runtime-availability';
import { validateId, validateOptionalRepoId } from '../lib/validation';
import { stopExactChatTurn } from './chat-cancel-exact';
import {
  getSession,
  chatHasNativeBackgroundWork,
  getActiveChatIds,
  getActiveSessionInfos,
  buildSessionKey,
  destroySession,
  markSessionForNextTurnRecreation,
  getSessionSelectedModel,
  getSessionProviderType,
  getSessionGlobalInstructionsSnapshot,
  shouldRecreateSessionOnNextTurn,
  updateSessionModel,
  isSessionAccountProxyRouted,
  isSessionAiCreditsRouted,
  getSessionAiCreditsRoutedState,
  restrictSessionApprovalRules,
  type AgentSession,
} from '@canopy/core-runtime/node/agent/session';
import {
  getActiveSessionCapabilityProfile,
  isProviderChangeAllowed,
  sessionHasActiveTurnOrNativeWork,
  updateSessionTurnSettingsModel,
  getContextUsageForSession,
} from '@canopy/desktop-shared/node/agent/session/session-manager';
import { isNoBillingSourceRefusalCached } from '../agents/no-billing-source-refusal';
import { captureTypedSteerTurnModelConfig } from '@canopy/core-runtime/node/agent/session';
import { generateHandoffSummary } from '@canopy/desktop-shared/node/agent/session/utils';
import {
  handoffModelUnavailableResponse,
  HandoffModelUnavailableError,
  resolveHandoffSummaryModel,
} from '@canopy/desktop-shared/node/agent/handoff-summary-model';
import {
  captureSessionWorkOwner,
  resolveAiCreditsScopeOwner,
  resolveSessionWorkOwner,
} from '../agents/work-owner';
import { buildHandoffSummaryInputFromTranscript } from '@canopy/agent-transcript';
import { resolveAgentModelRuntime } from '../agents/agent-model-runtime';
import { resolveSendModelPin } from '../agents/agent-default-model';
import { forkCodexThreadByIdViaOneShot } from '@canopy/core-runtime/node/agent/providers/codex';
import {
  answerChatQuestionFromRenderer,
  dismissChatQuestionFromRenderer,
  trackSettledChatQuestions,
} from '../chat-questions/respond';
import { normalizeAccountMcpSelections } from '../mcp/account-catalog';
import {
  commitGlobalInstructionsSnapshot,
  globalInstructionsSnapshotSaveFailed,
} from '../services/chat-instructions-snapshot';
import {
  getAdmittedChatStateService,
  getChatStateService,
} from '../services/chat-state-service';
import {
  assertChatPairingAuthorized,
  ChatSendAuthorizationRevokedError,
  consumeDispatchAuthorization,
  type AuthorizedChatDispatch,
  type ChatPairingCheck,
} from '../services/chat-dispatch-authorization';
import { reservePromptBindingSlot } from '../services/chat-turn-binding-slots';
import {
  createChatCommandDispatchOptions,
  dispatchTrustedChatCommand,
  setCoreChatSettingsHost,
} from '../canopy-runtime/core-chat-command-adapter';
import {
  dispatchTrustedChatQueueCancel,
  dispatchTrustedChatQueueForce,
  dispatchTrustedChatQueueUpdate,
  type DispatchChatQueueCommandOptions,
} from '../canopy-runtime/core-chat-queue-dispatch';
import type {
  CoreChatModelChange,
  CoreChatSettingsTarget,
} from '../canopy-runtime/core-chat-command-adapter';
import {
  createCoreChatSettingsHost,
  isModelChangeSuperseded,
} from '../services/chat-settings-host';
import { chatTurnApprovalRevision } from '../agent-runs/turn-approval-revision';
import {
  routeChatSendToDaemon,
  stopDaemonLaunchedTurn,
} from '../canopy-runtime/daemon-chat-send-launch';
import { resolveChatTurnCancelRoute } from '../canopy-runtime/core-chat-turn-adapter';
import { resolveChatMessagingRoute } from '../canopy-runtime/daemon-chat-messaging-route';
import { createDaemonHostChatSend } from '../canopy-runtime/daemon-host-chat-send';
import { approvalModeHandle } from '../agent-runs/turn-control-worker';
import type { ChatSettingsLiveEffects } from '../services/chat-settings-host';
import {
  CoreChatLifecycleResultSchema,
  CoreChatUpdateParamsSchema,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import {
  CanopyOperationError,
  canopyCapabilityUnavailableError,
} from '@canopy/core-runtime/runtime/errors';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../canopy-runtime/desktop-runtime-identity';
import type { DesktopCanopyRuntimeAccessors } from './index';
import type {
  ChatCommandExecutionOptions,
  ChatCommandRequest,
  ChatCommandResult,
  ChatStateCommandPort,
} from '@canopy/desktop-shared/types';

import { approvePlanExit, denyPlanExit } from '../mcp/plan-pending-requests';
import { readPreferencesFile } from './preferences';
import {
  findModelHarnessAssignmentsRefusal,
  type ModelHarnessAssignmentsRefusedBeforeSaveError,
  resolveFreshPinHarness,
  withoutUnpinnedHarnessEcho,
} from '../models/fresh-pin-harness';
import { setApprovalModeSetter } from './approvals';
import {
  beginApprovalModeTransition,
  clampToLiveApprovalMode,
  endApprovalModeTransition,
  getLiveApprovalMode,
  getPendingApprovalMode,
  isApprovalModeDowngrade,
  isApprovalModeTransitionCurrent,
  setLiveApprovalMode,
  withApprovalModeOperation,
} from '../approvals/live-approval-modes';
import { reevaluatePendingApprovalsForChat } from '../approvals/approval-session-registry';
import {
  getDiagnosticEventMetadata,
  getChatTurnAuditStatus,
  isRootTerminalChatEventData,
  isRecord,
  isTerminalChatEventData,
  readCodexRootThreadId,
} from '@canopy/desktop-shared/node/lib/chat-turn-audit';
import { sendToWindow, sendToWindowDetailed } from '../lib/window-send';
import { getExecutionObservabilityIngest } from '../observability/ingest';
import {
  buildExistingTabDispatchOptions,
  cancelWorktreeChatTurn,
  dispatchLocalWorktreeChatMessage,
  assertWatcherDeliveryIngress,
  OllamaRefusedBeforeSaveError,
  resumeStoppedWorktreeChatTurn,
  setAutoModelRoutingDispatcher,
  setDaemonHostChatSend,
  setSendModelPreparer,
  setWorktreeChatWindowAccessor,
  setSpecialNativeChatDispatcher,
} from '../services/chat-service';
import {
  getChatQueueService,
  type ChatQueueRevivalLease,
} from '../services/chat-queue-service';
import {
  readDaemonChatQueueSnapshot,
  respondDaemonChatQuestion,
  resumeDaemonStoppedChatTurn,
} from '../canopy-runtime/daemon-chat-live-turns-route';
import {
  cancelDaemonChatTransientRetry,
  readDaemonChatActiveSessions,
  readDaemonChatSessionContextUsage,
  readDaemonChatTransientRetrySnapshot,
  updateDaemonChatPlugins,
} from '../canopy-runtime/daemon-chat-sessions-route';
import { registerChatModelChangePublishGuard } from '../canopy-runtime/chat-model-change-owner-responder';
import { getDaemonDeferredToolsRoute } from '../canopy-runtime/daemon-deferred-tools-route';
import { getChatStateCommandPort } from './chat-state';
import { resetDaemonChatToPoint } from '../canopy-runtime/daemon-chat-lifecycle-instructions-route';
import { getStoppedTurnResumeService } from '@canopy/core-runtime/node/chat/state/services/stopped-turn-resume-service';
import { recordedChatInterest } from './chat-interest-registry';
import {
  assertNotSplitLocked,
  isSplitLocked,
} from '../services/split-lock-service';
import {
  installChatAutoArchiver,
  onCommittedArchiveUnblocks,
} from '../services/chat-auto-archive';
import { installSlackThreadUpdatesNotifier } from '../app-advisor/slack-thread-updates';
import { installBotTriggerReplyTurnWake } from '../bots/bot-trigger-reply';
import { chatCloseBlockReason } from '@canopy/core-runtime/node/agent/session';
import { dispatchAppAdvisorChatMessage } from '../app-advisor/chat-service';

import { dispatchPipelineEditorChatMessage } from '../pipeline-editor/chat-service';
import { WorkflowChatSendRefusedError } from '../pipeline-editor/workflow-send-refusal';
import { resetChatToPoint } from '../lib/chat-reset-to-point';
import { assertWritableScope } from '../lib/read-only-scope';
import { assertChatScopeAcceptsTurns } from '../lib/retired-chat-scope-guard';
import { buildSubmittedMessageText } from '../lib/chat-submitted-message';
import { loadProviderSwitchSeed } from '../lib/provider-switch-seed';
import {
  beginChatAutoRouting,
  captureChatTurnStopWithTurn,
  hasChatTurnToStop,
  stopChatTurn,
} from '../lib/chat-turn-stop';
import type { ChatTurnStopContext } from '../lib/chat-turn-cancel';
import {
  cancelTransientRetryForChat,
  holdTransientRetryForPairedSend,
  getTransientRetryStateSnapshot,
} from '../lib/transient-error-retry-service';
import { readPersistedChatDispatchMetadata } from '../lib/chat-tabs-reader';
import { buildPlanFileSystemInstruction } from '../lib/plan-system-instructions';
import { deferredToolsReloadCoordinator } from '../deferred-tools/reload-coordinator';
import { holdDispatchForDeferredReload } from '../services/deferred-reload-dispatch-hold';
import {
  hasQueuedHookChat,
  updateQueuedHookChatApprovalMode,
  updateQueuedHookChatModel,
  updateQueuedHookChatCodexFastMode,
  updateQueuedHookChatPlanMode,
  updateQueuedHookChatPluginSelections,
  updateQueuedHookChatThinkingLevel,
} from '../lib/hook-chat';
import {
  cancelQueuedHookChatInDaemon,
  forceQueuedHookChatInDaemon,
  setQueuedHookChatInterfaceModeInDaemon,
} from '../canopy-runtime/daemon-hook-queue-chat-controls-route';
import { getCoworkManagedSubdir } from '@canopy/desktop-shared/node/lib/cowork-managed-dir';
import { buildWorktreeInjectedToolPrompt } from '../canopy-tools/prompting';
import { buildCoworkDispatchSystemPromptAppend } from '../lib/cowork-chat-system-prompt';
import { chatAddressPrompt } from '@canopy/desktop-shared/lib/chat-address-prompt';
import { resolveClaudeForkResumePoint } from '@canopy/desktop-shared/lib/claude-fork-resume-point';
import { agentChatAddress } from '../lib/agent-chat-address';
import {
  composeSubmittedText,
  joinHiddenBlocks,
  raceWithTimeout,
  remainingMemoryBudgetMs,
} from '../memory/memory-context';
import { createOrgMemoryDeliveryTracker } from '../memory/delivery-tracker';
import { persistOrgMemoryUsedForChat } from '../lib/chat-tab-dispatch-utils';
import { MAX_TELEMETRY_CLIENT_ID_LENGTH } from '@canopy/protocol/telemetry';
import { clampId } from '@canopy/desktop-shared/lib/telemetry-mapping';
import {
  ORG_MEMORY_USED_EVENT_TYPE,
  type OrgMemoryUsedEventData,
} from '@canopy/desktop-shared/types';
import { prepareLocalMemoryContext } from '../memory/local/prepare';
import { resolveLocalMemoryPolicy } from '../memory/local/policy';
import { describeChatEventData } from '@canopy/desktop-shared/node/lib/chat-event-description';
import { buildStandaloneChatLinkTarget } from '../lib/standalone-link-target';
import { CHAT_UNIT_LABEL } from '@canopy/protocol/ui-labels';
import { startObservedHelperTask } from '../lib/helper-observed-task';
import { getStructuredHelperQueryErrorUsage } from '@canopy/desktop-shared/lib/structured-helper-query';
import {
  getResourceMonitorService,
  type ResourceGuardReservation,
} from '../resource-monitor';
import { getClaudeTerminalSessionService } from '../integration/claude-terminal-session-service';
import { assertUntrustedChatInput } from '../agent-messaging/untrusted-input';
import {
  assertLiveShareQuoteAvailable,
  carriesLiveShareQuote,
} from '../live-share/quote-attachment';
import { getDesktopIntegrationServer } from '../integration/desktop-integration-server';
import {
  WatcherDeliveryHeldError,
  captureCanonicalChatProducerContext,
  notifyCanonicalChatStarted,
  notifyCanonicalChatTerminal,
} from '../services/active-chat-input';
import { isApprovalMode } from '@canopy/desktop-shared/lib/approval-engine';
import { isUsageInitiationSource } from '@canopy/desktop-shared/lib/turn-utils';
import { scheduleSummaryGeneration } from '../lib/worktree-summary-scheduler';
import {
  namedModelTurnProvider,
  scheduleChatSummary,
  prepareOrgMemory,
} from '../lib/worktree-chat-turn';
import {
  readChatTabsFile,
  readLegacyIncompatibleEffort,
} from '../lib/chat-tabs-reader';
import { resolveChatTurnApprovalAuthority } from '../lib/chat-turn-approval-authority';
import { latchFirstTaskSubmitted } from '../notifications/campaigns/activation-signals';
import { routeDesktopAutoTurn } from '../model-routing/route-turn';
import {
  assertAutoRoutingCodexSpeed,
  resolveAutoRoutingCodexSpeed,
} from '@canopy/core-runtime/node/agent/providers/codex';
import {
  AutoModelRoutingApplyError,
  isAutoModelRoutingApplyError,
} from '../model-routing/apply-error';
import { materializeCodexCapabilityTransition } from '@canopy/core-runtime/node/agent/providers/codex';
import { resolvePersistedApprovalMode } from '../lib/approval-mode-resolution';
import {
  getEffectiveClaudeChatModePreferences,
  getPersistedClaudeChatInterfaceMode,
} from '../lib/claude-tui-chats';
import {
  projectQueueCancel,
  projectQueueEdit,
  projectQueueEditLock,
  projectQueueForce,
  type QueueCommandDispatch,
} from './chat-queue-projections';
import type { WorkOwner } from '@canopy/protocol/llm-gateway';
import { isOwnAppWindowMainFrame } from '../bots/local-person-sender';
import { keptRoutedBotModeOrigins } from '../bots/bot-mode-origins';
import type { BotModeOrigins } from '@canopy/protocol/bots/bot-mode-origins';
import { guardBotEntry } from '../bots/bot-entry-guard';
import {
  resolveRootRelativeFileReferences,
  validateMentionSend,
} from './chat-state';
import { readReferenceRoots } from './root-relative-references';

let chatCommandRuntime: DesktopCanopyRuntimeAccessors | undefined;

type SendFileReference = NonNullable<
  ChatSendMessageRequest['fileReferences']
>[number];

function isSendFileReference(value: unknown): value is SendFileReference {
  return (
    isRecord(value) &&
    typeof value.displayPath === 'string' &&
    typeof value.absolutePath === 'string'
  );
}

/**
 * The runtime that resolves a browser send's file mentions, or null when it
 * names none. What the send names is checked first, before any root or
 * receipt is read, so a malformed retry is refused, never replayed (CAN-8398).
 */
function admitFileMentions(
  req: ChatSendMessageRequest,
): DesktopCanopyRuntimeAccessors | null {
  const references = req.fileReferences;
  if (!references?.some((reference) => 'file' in reference)) return null;
  try {
    validateMentionSend(req, references);
  } catch (error) {
    throw classifyError(error, 'input.not_accepted');
  }
  if (chatCommandRuntime === undefined)
    throw new Error('This computer cannot resolve a file mention.');
  return chatCommandRuntime;
}

/**
 * A browser's send (an App Advisor or Bot chat's included) may mention a file
 * by its root and a path inside it (CAN-8398 R-a2), resolved against the
 * send's own roots as a `chat:command` mention is. A mention by path is
 * passed on unchecked, as before.
 */
async function withRootRelativeFileReferences(
  req: ChatSendMessageRequest,
  event: IpcMainInvokeEvent,
  runtime: DesktopCanopyRuntimeAccessors,
): Promise<ChatSendMessageRequest> {
  const references = req.fileReferences ?? [];
  const resolved = await resolveRootRelativeFileReferences(
    references,
    await readReferenceRoots(
      runtime.dispatcher,
      runtime.resolveCaller(event),
      req.projectId,
      req.worktreeId,
    ),
    'fileReferences',
    req.text,
  );
  const sent = new Set<unknown>(references);
  return {
    ...req,
    fileReferences: resolved.filter(
      (reference): reference is SendFileReference =>
        sent.has(reference) || isSendFileReference(reference),
    ),
  };
}

/**
 * The owner a standalone chat's session binds, read only when its saved model
 * may be a bare AI gateway id: one itself or an Agent's base model.
 */
async function standaloneChatOwner(
  model: string | undefined,
  session: { projectId: string; worktreeId: string; chatId: string },
): Promise<WorkOwner | undefined> {
  if (!model || (!needsOwnerGatewayModelId(model) && !isAgentModel(model)))
    return undefined;
  captureSessionWorkOwner(session);
  return resolveSessionWorkOwner(session);
}

const LOCAL_DESKTOP_CHAT_CALLER = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'desktop-main-chat',
  authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
  interfaceKind: 'desktop' as const,
  grants: ['core.chat.write' as const],
};

export function dispatchCanonicalChatCommand(
  request: ChatCommandRequest,
  executionOptions?: ChatCommandExecutionOptions,
  throughSettingsHost = false,
  daemonHooks?: {
    readonly publishGuardId?: string;
    readonly onDaemonRouted?: () => void;
  },
): Promise<ChatCommandResult> {
  if (!chatCommandRuntime) {
    const state = getChatStateService();
    return executionOptions
      ? state.command(request, executionOptions)
      : state.command(request);
  }
  const port =
    getAdmittedChatStateService() ??
    chatCommandRuntime.dispatcher.daemonChatStatePort ??
    getChatStateService();
  return dispatchTrustedChatCommand(request, {
    ...createChatCommandDispatchOptions(
      port,
      chatCommandRuntime.dispatcher,
      LOCAL_DESKTOP_CHAT_CALLER,
    ),
    ...(executionOptions ? { executionOptions } : {}),
    ...(throughSettingsHost ? { throughSettingsHost: true } : {}),
    ...(daemonHooks?.publishGuardId !== undefined
      ? { publishGuardId: daemonHooks.publishGuardId }
      : {}),
    ...(daemonHooks?.onDaemonRouted !== undefined
      ? { onDaemonRouted: daemonHooks.onDaemonRouted }
      : {}),
  });
}

type CanonicalChatCommandDispatch = (
  request: ChatCommandRequest,
  executionOptions?: ChatCommandExecutionOptions,
) => Promise<ChatCommandResult>;

/**
 * CAN-9908: a queue command through its own `core.chat.queue.entry.*`
 * instruction. Its port is the admitted in-process service, else the daemon
 * chat port once the daemon hosts chats; with neither, it refuses typed
 * rather than building main's chat state. Without the canonical runtime it
 * runs in process, as `dispatchCanonicalChatCommand` does.
 */
function dispatchCanonicalChatQueueCommand(
  dispatchQueue: (
    request: ChatCommandRequest,
    options: DispatchChatQueueCommandOptions,
  ) => Promise<ChatCommandResult>,
  request: ChatCommandRequest,
  executionOptions?: ChatCommandExecutionOptions,
): Promise<ChatCommandResult> {
  if (!chatCommandRuntime)
    return dispatchCanonicalChatCommand(request, executionOptions);
  // The admitted in-process service and the daemon chat port never coexist
  // (admission ends once the daemon reads chat state), so the order only
  // picks whichever this computer has.
  const port =
    getAdmittedChatStateService() ??
    chatCommandRuntime.dispatcher.daemonChatStatePort;
  if (!port) throw canopyCapabilityUnavailableError();
  return dispatchQueue(request, {
    port,
    dispatcher: chatCommandRuntime.dispatcher,
    caller: LOCAL_DESKTOP_CHAT_CALLER,
    ...(executionOptions ? { executionOptions } : {}),
  });
}

const dispatchCanonicalChatQueueUpdate: CanonicalChatCommandDispatch = (
  request,
  executionOptions,
) =>
  dispatchCanonicalChatQueueCommand(
    dispatchTrustedChatQueueUpdate,
    request,
    executionOptions,
  );
const dispatchCanonicalChatQueueCancel: CanonicalChatCommandDispatch = (
  request,
  executionOptions,
) =>
  dispatchCanonicalChatQueueCommand(
    dispatchTrustedChatQueueCancel,
    request,
    executionOptions,
  );
const dispatchCanonicalChatQueueForce: CanonicalChatCommandDispatch = (
  request,
  executionOptions,
) =>
  dispatchCanonicalChatQueueCommand(
    dispatchTrustedChatQueueForce,
    request,
    executionOptions,
  );
const codexCapabilityTransitionLocks = new Map<string, Promise<void>>();
const modelChangeLocks = new Map<string, Promise<void>>();

/**
 * Valid `purpose` values for `chatPreparePlanFileSystemInstruction`. A `Set`
 * rather than plain-object indexing for the same prototype-pollution reason
 * as {@link HANDOFF_SUMMARY_KINDS}: an IPC payload of `'constructor'` must not
 * resolve as a valid purpose.
 */
const PLAN_FILE_INSTRUCTION_PURPOSES: ReadonlySet<unknown> =
  new Set<PlanFileInstructionPurpose>(['authored-plan', 'active-plan']);
type NormalizedModelSettings = {
  thinkingLevel: NonNullable<ChatTabSettingsPatch['thinkingLevel']>;
  modelConfig: AgentModelConfig;
  codexFastModeEnabled: boolean;
  interfaceMode: ChatInterfaceMode | null;
};

/**
 * Every `HandoffSummaryKind`, mapped to itself. Declaring this as a
 * `Record<HandoffSummaryKind, HandoffSummaryKind>` makes a new union member a
 * compile error rather than a value that silently fails to parse. The values
 * (not the keys) are what the lookup returns, which narrows an arbitrary IPC
 * payload without a cast — the same pattern `parseAgentAuditEventType` uses.
 */
const HANDOFF_SUMMARY_KIND_VALUES: Record<
  HandoffSummaryKind,
  HandoffSummaryKind
> = {
  'continue-on-other-harness': 'continue-on-other-harness',
  'stale-session': 'stale-session',
  'archived-chat': 'archived-chat',
  'oversized-chat': 'oversized-chat',
};

/**
 * A `Map` rather than plain-object indexing: object lookup would resolve
 * inherited `Object.prototype` keys, so an IPC payload of `'constructor'`
 * would parse as a valid kind instead of `undefined`.
 */
const HANDOFF_SUMMARY_KINDS: ReadonlyMap<unknown, HandoffSummaryKind> = new Map(
  Object.values(HANDOFF_SUMMARY_KIND_VALUES).map((kind) => [kind, kind]),
);

/**
 * Audit label suffix per handoff kind. Exhaustive for the same reason: adding
 * a kind without a suffix here is a compile error instead of a new flow that
 * silently shows the generic label in the Audit Trail.
 */
const HANDOFF_SUMMARY_KIND_SUFFIXES: Record<HandoffSummaryKind, string> = {
  'continue-on-other-harness': ' (Continue)',
  'stale-session': ' (Stale Session)',
  'archived-chat': ' (Archive)',
  'oversized-chat': ' (Oversized Chat)',
};

function readHandoffSummaryKind(
  value: unknown,
): HandoffSummaryKind | undefined {
  return HANDOFF_SUMMARY_KINDS.get(value);
}

function handoffSummaryAuditLabel(
  kind: HandoffSummaryKind | undefined,
): string {
  const suffix = kind ? HANDOFF_SUMMARY_KIND_SUFFIXES[kind] : '';
  return `${CHAT_UNIT_LABEL} Handoff Summary${suffix}`;
}

function buildHandoffSummaryLinkTarget(
  req: GenerateHandoffSummaryRequest,
): AgentAuditLinkTarget {
  // Default Bot only: the audit link contract names the Orchestrator page.
  if (req.projectId === APP_ADVISOR_PROJECT_ID) {
    return {
      page: 'main',
      kind: 'app-advisor',
      chatId: req.chatId,
    };
  }
  if (isCoworkWorkspace(req.projectId)) {
    // `isCoworkWorkspace` deliberately aliases the legacy standalone sentinel,
    // and in that shape the real cowork workspace id lives in `worktreeId`.
    // Persisting the sentinel itself would make Inspect call
    // `switchChatProject('standalone-chat')` — a dead link for exactly the
    // compatibility keying the repo preserves. Normalize the same way
    // `portalChatEventScope` in `services/chat-service.ts` does.
    const coworkWorkspaceId =
      req.projectId === STANDALONE_CHAT_PROJECT_ID
        ? req.worktreeId
        : req.projectId;
    // Pass `chatId` through unchanged — never fall back to `worktreeId`. In
    // cowork the `worktreeId` slot carries the Work Entry id, and
    // `AuditTrailPage.openEntry` feeds `chatId` straight to `selectChat`,
    // which resolves "which Work Entry owns this chat" and would never match
    // an entry id. A workspace-level target (no `chatId`) still navigates
    // correctly, so a missing id degrades better than a wrong one.
    return buildStandaloneChatLinkTarget(coworkWorkspaceId, req.chatId);
  }
  return {
    page: 'main',
    kind: 'worktree-chat',
    projectId: req.projectId,
    worktreeId: req.worktreeId,
    chatId: req.chatId,
  };
}

async function withCodexCapabilityTransitionLock<T>(
  key: string,
  work: () => Promise<T>,
): Promise<T> {
  const previous = codexCapabilityTransitionLocks.get(key) ?? Promise.resolve();
  let release = (): void => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => gate);
  codexCapabilityTransitionLocks.set(key, tail);
  await previous;
  try {
    return await work();
  } finally {
    release();
    if (codexCapabilityTransitionLocks.get(key) === tail) {
      codexCapabilityTransitionLocks.delete(key);
    }
  }
}

async function withModelChangeLock<T>(
  key: string,
  work: () => Promise<T>,
): Promise<T> {
  const previous = modelChangeLocks.get(key) ?? Promise.resolve();
  let release = (): void => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => gate);
  modelChangeLocks.set(key, tail);
  await previous;
  try {
    return await work();
  } finally {
    release();
    if (modelChangeLocks.get(key) === tail) modelChangeLocks.delete(key);
  }
}

function logUndeliveredChatEvent(
  projectId: string,
  worktreeId: string,
  chatId: string,
  data: unknown,
): void {
  // eslint-disable-next-line no-console
  console.warn('[chat-ipc] Renderer unavailable for chat event', {
    projectId,
    worktreeId,
    chatId,
    eventType: describeChatEventData(data),
    terminal: isTerminalChatEventData(data),
    sessions: getActiveSessionInfos(projectId, worktreeId),
  });
}

function findMatchingSessionInfo(
  projectId: string,
  worktreeId: string,
  chatId: string,
): ChatActiveSessionInfo | undefined {
  return getActiveSessionInfos(projectId, worktreeId).find(
    (session) => session.chatId === chatId,
  );
}

function recordUndeliveredChatEventDiagnostic(options: {
  projectId: string;
  worktreeId: string;
  chatId: string;
  data: unknown;
  providerType?: AgentProviderType;
  model?: ChatModel;
  sendFailureReason:
    | 'no_window'
    | 'window_destroyed'
    | 'webcontents_destroyed'
    | 'webcontents_crashed'
    | 'frame_destroyed'
    | 'frame_detached'
    | 'render_frame_disposed';
}): void {
  const matchingSession = findMatchingSessionInfo(
    options.projectId,
    options.worktreeId,
    options.chatId,
  );
  const eventType = describeChatEventData(options.data, {
    includePhaseEvents: true,
  });
  const eventMetadata = getDiagnosticEventMetadata(options.data);
  const timestamp = new Date().toISOString();

  void readPersistedChatDispatchMetadata(
    options.projectId,
    options.worktreeId,
    options.chatId,
  )
    .catch(
      (): PersistedChatDispatchMetadata =>
        ({}) satisfies PersistedChatDispatchMetadata,
    )
    .then((persistedMetadata) => {
      getExecutionObservabilityIngest().recordSessionDiagnostic({
        version: 1,
        timestamp,
        kind: 'chat_event_undelivered',
        sessionKey: buildSessionKey(
          options.projectId,
          options.worktreeId,
          options.chatId,
        ),
        projectId: options.projectId,
        worktreeId: options.worktreeId,
        chatId: options.chatId,
        providerType:
          matchingSession?.providerType ??
          eventMetadata.providerType ??
          options.providerType ??
          persistedMetadata.providerType ??
          'unknown',
        ...(matchingSession?.model ||
        eventMetadata.model ||
        options.model ||
        persistedMetadata.model
          ? {
              model:
                matchingSession?.model ??
                eventMetadata.model ??
                options.model ??
                persistedMetadata.model,
            }
          : {}),
        ...(typeof matchingSession?.turnActive === 'boolean'
          ? { turnActive: matchingSession.turnActive }
          : {}),
        ...(typeof matchingSession?.turnCount === 'number'
          ? { turnCount: matchingSession.turnCount }
          : {}),
        ...(typeof matchingSession?.pendingMessageCount === 'number'
          ? { pendingMessageCount: matchingSession.pendingMessageCount }
          : {}),
        ...(matchingSession?.lastEventType
          ? { lastEventType: matchingSession.lastEventType }
          : {}),
        ...(typeof matchingSession?.lastActivityAt === 'number'
          ? { lastActivityAt: matchingSession.lastActivityAt }
          : {}),
        eventType,
        terminal: isTerminalChatEventData(options.data),
        sendFailureReason: options.sendFailureReason,
      });
    });
}

function sendChatEvent(
  win: BrowserWindow | null,
  projectId: string,
  worktreeId: string,
  chatId: string,
  data: unknown,
  context?: {
    providerType?: AgentProviderType;
    model?: ChatModel;
  },
): void {
  const delivery = sendToWindowDetailed(win, IPC_CHANNELS.chatEvent, {
    projectId,
    worktreeId,
    chatId,
    data,
  });

  if (!delivery.delivered) {
    logUndeliveredChatEvent(projectId, worktreeId, chatId, data);
    recordUndeliveredChatEventDiagnostic({
      projectId,
      worktreeId,
      chatId,
      data,
      providerType: context?.providerType,
      model: context?.model,
      sendFailureReason: delivery.reason,
    });
  }
}

/**
 * Resolve the conceptual cowork/standalone chat-project id for meta/history
 * persistence, or `undefined` when the target isn't a cowork chat at all.
 * The legacy standalone-chat sentinel keying carries the conceptual id in
 * `worktreeId`; the rekeyed renderer sends the real cowork workspace id
 * directly in `projectId` (with `worktreeId` fixed to the cowork home
 * worktree slot), so for a real cowork id the conceptual id is `projectId`
 * itself.
 */
function resolveStandaloneChatProjectId(
  projectId: string,
  worktreeId: string,
): string | undefined {
  if (projectId === STANDALONE_CHAT_PROJECT_ID) {
    return worktreeId;
  }
  return isCoworkWorkspace(projectId) ? projectId : undefined;
}

/**
 * Commit a renderer-adjustable settings change to the canonical tab. The
 * legacy settings channels remain the transport, but durable state is
 * main-owned: without this commit a desktop-side flip would live only in the
 * session/renderer memory, never reach a connected portal projection, and be
 * lost on restart. `not_found` is normally tolerated because queued hook
 * placeholders and already-closed tabs have no canonical record to patch;
 * callers that must acknowledge a durable update can require the tab to exist.
 */
async function commitCanonicalTabSettings(
  projectId: string,
  worktreeId: string,
  chatId: string,
  patch: ChatTabSettingsPatch,
  options: { requireExisting?: boolean } = {},
): Promise<void> {
  const result = await dispatchCanonicalChatCommand({
    schemaVersion: 1,
    commandId: `settings-${randomUUID()}`,
    projectId,
    worktreeId,
    command: { type: 'chat.patch_tab_settings', tabId: chatId, patch },
  });
  if (result.outcome === 'not_found' && options.requireExisting) {
    throw new Error('Chat tab was not found while updating tools');
  }
  if (
    result.outcome !== 'applied' &&
    result.outcome !== 'already_applied' &&
    result.outcome !== 'not_found'
  ) {
    throw new Error(
      `Canonical settings patch was ${result.outcome}: ${result.reason ?? 'unknown reason'}`,
    );
  }
}

/** Dispatches a client-style settings update through `core.chat.update` (CAN-4110 D3). */
async function updateChatSettingsThroughCore(
  target: CoreChatSettingsTarget,
  patch: ChatTabSettingsPatch,
  canCommitSettings?: ChatPairingCheck,
  legacyCodexEffort = false,
): Promise<ChatCommandResult> {
  const { projectId, worktreeId, chatId } = target;
  const commandId = `settings-${randomUUID()}`;
  let result: ChatCommandResult;
  if (canCommitSettings) {
    result = await dispatchCanonicalChatCommand(
      {
        schemaVersion: 1,
        projectId,
        worktreeId,
        commandId,
        command: { type: 'chat.patch_tab_settings', tabId: chatId, patch },
      },
      {
        ...(legacyCodexEffort ? { legacyCodexEffort: true } : {}),
        remoteController: true,
        canCommitSettings,
      },
      true,
    );
  } else if (chatCommandRuntime) {
    try {
      result = CoreChatLifecycleResultSchema.parse(
        await chatCommandRuntime.dispatcher.instruction(
          'core.chat.update',
          CoreChatUpdateParamsSchema.parse({
            projectId,
            worktreeId,
            commandId,
            action: { type: 'chat.patch_tab_settings', tabId: chatId, patch },
            _meta: { idempotencyKey: commandId },
          }),
          {
            caller: {
              principalId: 'local-desktop-user',
              clientInstanceId: 'desktop-main-chat',
              authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
              interfaceKind: 'desktop',
              grants: ['core.chat.write'],
            },
            metadata: { idempotencyKey: commandId },
          },
        ),
      );
    } catch (error) {
      if (
        error instanceof CanopyOperationError &&
        error.runtimeCause instanceof Error
      )
        throw error.runtimeCause;
      throw error;
    }
  } else {
    result = await createInstalledChatSettingsHost().applySettings(
      {
        commandId,
        target,
        ...(patch.planMode === undefined || patch.planMode === null
          ? {}
          : { planMode: patch.planMode }),
        ...(patch.modelConfig?.thinkingLevel === undefined
          ? {}
          : { thinkingLevel: patch.modelConfig.thinkingLevel }),
        ...(patch.modelConfig?.speed === undefined
          ? {}
          : { speed: patch.modelConfig.speed }),
      },
      getChatStateService(),
    );
  }
  if (
    result.outcome !== 'applied' &&
    result.outcome !== 'already_applied' &&
    result.outcome !== 'not_found'
  ) {
    throw new Error(
      `Canonical settings patch was ${result.outcome}: ${result.reason ?? 'unknown reason'}`,
    );
  }
  return result;
}

/** The post-commit effects of the plan, thinking and Codex speed setters. */
function chatSettingsLiveEffects(): ChatSettingsLiveEffects {
  return {
    planMode: async ({ projectId, worktreeId, chatId }, enabled) => {
      updateQueuedHookChatPlanMode({ projectId, worktreeId, chatId, enabled });
      await getClaudeTerminalSessionService().setPlanMode(
        projectId,
        worktreeId,
        chatId,
        enabled,
      );
      const session = getSession(projectId, worktreeId, chatId);
      if (session) {
        if (!sessionHasActiveTurnOrNativeWork(projectId, worktreeId, chatId)) {
          await session.setPlanMode(enabled);
        }
        if (!isCoworkWorkspace(projectId)) {
          markSessionForNextTurnRecreation(
            projectId,
            worktreeId,
            chatId,
            'plan',
          );
        }
      }
      getChatQueueService().refreshRestartHold({
        projectId,
        worktreeId,
        chatId,
      });
    },
    thinkingLevel: async ({ projectId, worktreeId, chatId }, level) => {
      updateQueuedHookChatThinkingLevel({
        projectId,
        worktreeId,
        chatId,
        level,
      });
      const session = getSession(projectId, worktreeId, chatId);
      if (
        session &&
        !sessionHasActiveTurnOrNativeWork(projectId, worktreeId, chatId)
      ) {
        await session.setThinkingLevel(level);
      }
    },
    speed: async ({ projectId, worktreeId, chatId }, speed) => {
      updateQueuedHookChatCodexFastMode({
        projectId,
        worktreeId,
        chatId,
        enabled: codexSpeedFastMode(speed),
        speed,
      });
      const session = getSession(projectId, worktreeId, chatId);
      if (session) {
        try {
          await applyAgentSessionCodexSpeed(session, speed);
        } catch (error) {
          // The durable choice is kept; the next send's admission reports
          // that this session cannot run the requested speed.
          if (!(error instanceof CodexSpeedUnsupportedError)) throw error;
        }
      }
    },
  };
}

let chatSettingsWindow: () => BrowserWindow | null = () => null;

function createInstalledChatSettingsHost(): ReturnType<
  typeof createCoreChatSettingsHost
> {
  return createCoreChatSettingsHost({
    withChatSettingsLock: (target, work) =>
      withModelChangeLock(
        buildSessionKey(target.projectId, target.worktreeId, target.chatId),
        work,
      ),
    readTab: (target) =>
      readCanonicalChatTab(target.projectId, target.worktreeId, target.chatId),
    effects: chatSettingsLiveEffects(),
    changeModel: (change, port) =>
      changeChatModelThroughCore(change, port, chatSettingsWindow),
  });
}

/**
 * A plugin change never replaces a session in the middle of a reply, on any
 * harness (CAN-9876, CAN-9858). While a turn runs or native background work
 * lives, the session keeps the plugins it started with and is recreated at
 * its next turn; the `plugins` reason makes it report `settings_change`, so
 * the composer explains why a new message waits. A deferred tools reload is
 * the exception: it replaces the session to continue the same turn.
 */
function pluginChangeWaitsForNextTurn(
  target: { projectId: string; worktreeId: string; chatId: string },
  deferredReloadActive: boolean,
): boolean {
  const { projectId, worktreeId, chatId } = target;
  return (
    (sessionHasActiveTurnOrNativeWork(projectId, worktreeId, chatId) &&
      !deferredReloadActive) ||
    chatHasNativeBackgroundWork(projectId, worktreeId, chatId)
  );
}

/**
 * Persist a chat's plugin selections and restart or recreate its provider
 * session so the next turn runs with them. Shared by the plugin picker IPC
 * and the deferred-tools reload host (CAN-4127).
 */
export async function applyChatPluginSelectionsUpdate(
  req: ChatUpdatePluginsRequest,
  // Main-only, never from the IPC DTO: the caller already committed these
  // selections through a checked core.chat.update (CAN-5999).
  options: { readonly committed?: true } = {},
): Promise<ChatUpdatePluginsResponse> {
  const { projectId, worktreeId, chatId } = req;
  assertWritableScope(projectId);
  validateId(projectId, 'projectId');
  validateId(worktreeId, 'worktreeId');
  validateId(chatId, 'chatId');
  const normalizedTombstones =
    req.disabledGlobalPluginSelections !== undefined
      ? normalizePluginSelectionTombstones(req.disabledGlobalPluginSelections)
      : undefined;
  let committedSessionId: string | undefined;
  let refused: ChatUpdatePluginsResponse | undefined;
  const deferredReloadActive = deferredToolsReloadCoordinator.hasActiveReload({
    projectId,
    worktreeId,
    chatId,
  });
  const activeInfoAtUpdateStart = getActiveSessionInfos(
    projectId,
    worktreeId,
  ).find((info) => info.chatId === chatId);
  let recreateAtNextTurn = pluginChangeWaitsForNextTurn(
    { projectId, worktreeId, chatId },
    deferredReloadActive,
  );
  if (
    activeInfoAtUpdateStart?.executionHarness === 'codex' &&
    (activeInfoAtUpdateStart.pendingMessageCount ?? 0) > 0
  ) {
    throw new Error(
      'Wait for queued Codex messages to finish before updating tools',
    );
  }
  // Workflow chats keep no Codex rollout, so nothing is materialized for them.
  if (
    req.materializeCodexThread &&
    !isPipelineEditorChatScope(projectId, worktreeId)
  ) {
    await withCodexCapabilityTransitionLock(
      `${projectId}/${worktreeId}/${chatId}`,
      async () => {
        const tabsFile = await readChatTabsFile(projectId, worktreeId);
        const tabIndex = tabsFile.tabs.findIndex((tab) => tab.id === chatId);
        const persistedTab = tabsFile.tabs[tabIndex];
        if (!persistedTab) {
          throw new Error('Chat tab was not found while updating tools');
        }
        const activeSession = getSession(projectId, worktreeId, chatId);
        // The owner session receives the provider thread id before the
        // renderer's debounced tab write necessarily reaches disk. Use that
        // owner-bound id as the fallback for both direct saves and deferred
        // reloads so a just-completed Codex turn cannot be mistaken for a
        // concurrent chat replacement.
        const activeProviderThreadId = activeSession?.getProviderSessionId
          ? activeSession.getProviderSessionId()
          : undefined;
        const sourceThreadId =
          persistedTab.sdkSessionId ?? activeProviderThreadId;
        const persistedHarness =
          persistedTab.executionHarness ??
          inferLegacyExecutionHarness({
            model: persistedTab.model,
            providerType: persistedTab.providerType,
            hasStarted:
              (persistedTab.transcript?.messageCount ??
                persistedTab.transcript?.committedMessageCount ??
                persistedTab.messages.length) > 0 || Boolean(sourceThreadId),
          });
        if (
          (req.expectedCurrentThreadId !== undefined &&
            sourceThreadId !== req.expectedCurrentThreadId) ||
          persistedHarness !== 'codex'
        ) {
          throw new Error('Chat changed while tools were being updated');
        }
        const activeInfo = getActiveSessionInfos(projectId, worktreeId).find(
          (info) => info.chatId === chatId,
        );
        const capabilityProfile = getActiveSessionCapabilityProfile(
          projectId,
          worktreeId,
          chatId,
        );
        if ((activeInfo?.pendingMessageCount ?? 0) > 0) {
          throw new Error(
            'Wait for queued Codex messages to finish before updating tools',
          );
        }
        const hasNativeBackgroundWork = chatHasNativeBackgroundWork(
          projectId,
          worktreeId,
          chatId,
        );
        recreateAtNextTurn =
          recreateAtNextTurn ||
          (Boolean(activeInfo?.turnActive) && !deferredReloadActive) ||
          hasNativeBackgroundWork;
        if (recreateAtNextTurn) {
          // Keep the in-flight turn on its original immutable capability
          // snapshot. The renderer persists the new selections immediately;
          // the next send recreates the session and materializes the finished
          // thread history with those selections.
          return;
        }
        if (sourceThreadId) {
          // Mirror `resolveProviderType` in the session manager: the model
          // decides the execution backend whenever it resolves in the
          // catalog, and the persisted `providerType` is only the fallback
          // for a model the catalog does not know (an Ollama model whose
          // server has not been detected this launch). Trusting the persisted
          // field outright is a second source of truth: on drift the
          // transition would resolve the `native` family and skip the Ollama
          // loopback config while still handing a raw `ollama-*` model id to
          // a canonical Codex app-server.
          const persistedModelSource = persistedTab.model
            ? getModelSource(persistedTab.model)
            : undefined;
          const transitionProviderType: CodexReasoningProviderType | undefined =
            persistedModelSource === 'ollama' ||
            (persistedModelSource === undefined &&
              persistedTab.providerType === 'ollama')
              ? 'ollama'
              : undefined;
          const preferences = await readPreferencesFile().catch(() => null);
          const approvalMode = await resolvePersistedApprovalMode(
            projectId,
            worktreeId,
            persistedTab.approvalMode,
          );
          const routedState = getSessionAiCreditsRoutedState(
            projectId,
            worktreeId,
            chatId,
          );
          const transition = await materializeCodexCapabilityTransition({
            projectId,
            worktreeId,
            chatId,
            sourceThreadId,
            pluginSelections: req.pluginSelections,
            approvalMode,
            ...(req.disabledGlobalPluginSelections !== undefined
              ? {
                  disabledGlobalPluginSelections:
                    req.disabledGlobalPluginSelections,
                }
              : {}),
            ...(req.selectedRepoId
              ? { selectedRepoId: req.selectedRepoId }
              : persistedTab.selectedRepoId
                ? { selectedRepoId: persistedTab.selectedRepoId }
                : {}),
            ...(persistedTab.model ? { model: persistedTab.model } : {}),
            // Ollama threads are their own reasoning route family; without
            // this they would resolve to `native` and could resume under a
            // native OpenAI model, replaying provider-private reasoning.
            ...(transitionProviderType
              ? { providerType: transitionProviderType }
              : {}),
            // Tri-state: forward the routing decision only when a live
            // session actually reports one. Sending `false` for an idle chat
            // would tell the transition that a gateway-routed chat is
            // native, stripping its cached reasoning and mis-stamping the
            // replacement lease.
            ...(routedState !== undefined
              ? { aiCreditsRouted: routedState }
              : {}),
            maxConcurrentSubagents: preferences?.codexMaxConcurrentSubagents,
            multiAgentEnabled:
              preferences?.codexMultiAgentStandaloneChatsEnabled,
            localMemoryEnabled: preferences?.localMemoryEnabled === true,
            ...(capabilityProfile
              ? {
                  assistantMode: capabilityProfile.assistantMode,
                  codeGraphToolsAdvertised:
                    capabilityProfile.codeGraphToolsAdvertised,
                  interfaceTools: capabilityProfile.interfaceTools,
                }
              : {}),
          });
          try {
            const nextSessionId = transition.handle.threadId;
            const latestActiveInfoBeforeCommit = getActiveSessionInfos(
              projectId,
              worktreeId,
            ).find((info) => info.chatId === chatId);
            if ((latestActiveInfoBeforeCommit?.pendingMessageCount ?? 0) > 0) {
              throw new Error(
                'Wait for queued Codex messages to finish before updating tools',
              );
            }
            const changedDefaults = await projectDefaultsChangedSince(req);
            if (changedDefaults !== null) {
              refused = {
                pluginSelections: normalizePluginSelections(
                  persistedTab.pluginSelections,
                ),
                defaultsChanged: { projectDefaults: changedDefaults },
              };
              await transition.handle.delete().catch(() => {});
              return;
            }
            // Materialization awaits provider work while chat events can
            // advance the repository revision. Commit only the intended
            // fields against the latest tab; a stale full snapshot would
            // silently lose this metadata update during reconciliation.
            const { updated } =
              await getChatStateService().updateCompatibilityTab(
                { projectId, worktreeId },
                chatId,
                (currentTab) => {
                  if (
                    (currentTab.sdkSessionId !== persistedTab.sdkSessionId &&
                      currentTab.sdkSessionId !== sourceThreadId) ||
                    currentTab.model !== persistedTab.model ||
                    currentTab.providerType !== persistedTab.providerType
                  ) {
                    throw new Error(
                      'Chat changed while tools were being updated',
                    );
                  }
                  const nextTab: PersistedChatTab = {
                    ...currentTab,
                    sdkSessionId: nextSessionId,
                    pluginSelections: req.pluginSelections,
                    ...(typeof req.deferredToolsAllowed === 'boolean'
                      ? { deferredToolsAllowed: req.deferredToolsAllowed }
                      : {}),
                  };
                  if (req.disabledGlobalPluginSelections !== undefined) {
                    if (normalizedTombstones) {
                      nextTab.disabledGlobalPluginSelections =
                        normalizedTombstones;
                    } else {
                      delete nextTab.disabledGlobalPluginSelections;
                    }
                  }
                  return nextTab;
                },
                undefined,
                { metadataOnly: true },
              );
            if (!updated) {
              throw new Error(
                'Chat tab was removed while tools were being updated',
              );
            }
            committedSessionId = nextSessionId;
            await transition.handle.unsubscribe();
          } catch (error) {
            await transition.handle.delete().catch(() => {});
            throw error;
          } finally {
            await transition.releaseRoutes();
          }
        }
      },
    );
  }
  if (refused) return refused;
  if (!committedSessionId) {
    const latestActiveInfoBeforeRuntimeUpdate = getActiveSessionInfos(
      projectId,
      worktreeId,
    ).find((info) => info.chatId === chatId);
    if (
      latestActiveInfoBeforeRuntimeUpdate?.executionHarness === 'codex' &&
      (latestActiveInfoBeforeRuntimeUpdate.pendingMessageCount ?? 0) > 0
    ) {
      throw new Error(
        'Wait for queued Codex messages to finish before updating tools',
      );
    }
  }
  if (committedSessionId === undefined) {
    await withCodexCapabilityTransitionLock(
      `${projectId}/${worktreeId}/${chatId}`,
      async () => {
        const canonicalTabs = await getChatStateService().getCompatibilityTabs({
          projectId,
          worktreeId,
        });
        const canonicalTab = canonicalTabs.tabs.find(
          (tab) => tab.id === chatId,
        );
        if (
          !canonicalTab &&
          !hasQueuedHookChat({ projectId, worktreeId, chatId })
        ) {
          throw new Error('Chat tab was not found while updating tools');
        }
        if (!canonicalTab) {
          return;
        }
        const activeSession = getSession(projectId, worktreeId, chatId);
        const currentThreadId =
          activeSession?.getProviderSessionId?.() ?? canonicalTab.sdkSessionId;
        if (
          req.expectedCurrentThreadId !== undefined &&
          currentThreadId !== req.expectedCurrentThreadId
        ) {
          throw new Error('Chat changed while tools were being updated');
        }
        // Deferred reload can arrive before the renderer observes the
        // provider's init event. Capture continuity before teardown clears
        // the old session, so the resume cannot silently start fresh.
        if (deferredReloadActive && currentThreadId) {
          committedSessionId = currentThreadId;
        }
        if (options.committed) {
          // Never write again: a selection edited since the commit stays,
          // and these older ones do not reach the live session.
          if (
            !committedSelectionsStillStored(
              canonicalTab.pluginSelections,
              req.pluginSelections,
            )
          )
            throw new Error(
              'Chat plugins changed while tools were being updated',
            );
          return;
        }
        const changedDefaults = await projectDefaultsChangedSince(req);
        if (changedDefaults !== null) {
          refused = {
            pluginSelections: normalizePluginSelections(
              canonicalTab.pluginSelections,
            ),
            defaultsChanged: { projectDefaults: changedDefaults },
          };
          return;
        }
        await commitCanonicalTabSettings(
          projectId,
          worktreeId,
          chatId,
          {
            pluginSelections: req.pluginSelections,
            ...(typeof req.deferredToolsAllowed === 'boolean'
              ? { deferredToolsAllowed: req.deferredToolsAllowed }
              : {}),
            ...(req.disabledGlobalPluginSelections !== undefined
              ? {
                  disabledGlobalPluginSelections: normalizedTombstones ?? {},
                }
              : {}),
          },
          {
            requireExisting: true,
          },
        );
      },
    );
  }
  if (refused) return refused;
  getChatQueueService().updateQueuedPluginSelections(
    { projectId, worktreeId, chatId },
    req.pluginSelections,
    req.deferredToolsAllowed,
  );
  updateQueuedHookChatPluginSelections({
    projectId,
    worktreeId,
    chatId,
    pluginSelections: req.pluginSelections,
    deferredToolsAllowed: req.deferredToolsAllowed,
  });
  getClaudeTerminalSessionService().updateDeferredToolsContext(
    projectId,
    worktreeId,
    chatId,
    {
      pluginSelections: req.pluginSelections,
      deferredToolsAllowed: req.deferredToolsAllowed,
    },
  );
  const terminalState = getClaudeTerminalSessionService().getState(
    projectId,
    worktreeId,
    chatId,
  );
  if (terminalState?.sessionKey) {
    getDesktopIntegrationServer().updateCanopyWorktreeSessionPluginSelections(
      terminalState.sessionKey,
      req.pluginSelections,
    );
  }
  if (typeof req.deferredToolsAllowed === 'boolean') {
    if (terminalState?.sessionKey) {
      getDesktopIntegrationServer().updateCanopyWorktreeSessionDeferredToolsAllowed(
        terminalState.sessionKey,
        req.deferredToolsAllowed,
      );
    }
  }
  const session = getSession(projectId, worktreeId, chatId);
  if (session) {
    recreateAtNextTurn =
      recreateAtNextTurn ||
      pluginChangeWaitsForNextTurn(
        { projectId, worktreeId, chatId },
        deferredReloadActive,
      );
    if (recreateAtNextTurn) {
      markSessionForNextTurnRecreation(
        projectId,
        worktreeId,
        chatId,
        'plugins',
      );
    } else {
      // Destroy the idle session so the next sendMessage creates a new one
      // with the updated plugin selections. Claude resumes via sdkSessionId.
      // Direct Codex saves already committed a start/inject replacement;
      // deferred Codex reloads reconstruct on the next send.
      await destroySession(projectId, worktreeId, chatId, {
        suppressObservabilityInterrupt: deferredReloadActive,
        retainDelegations: true,
      });
    }
  }
  getChatQueueService().refreshRestartHold({ projectId, worktreeId, chatId });

  // The desired plugin snapshot was persisted above under the transition
  // lock; the renderer still mirrors the response into its local tab state.
  return {
    pluginSelections: req.pluginSelections,
    // Echo the normalized replacement (empty object = cleared) — the
    // renderer stores and later re-persists this value, so it must match
    // what was actually written, not the raw request payload.
    ...(req.disabledGlobalPluginSelections !== undefined
      ? {
          disabledGlobalPluginSelections: normalizedTombstones ?? {},
        }
      : {}),
    ...(typeof req.deferredToolsAllowed === 'boolean'
      ? { deferredToolsAllowed: req.deferredToolsAllowed }
      : {}),
    ...(committedSessionId ? { sdkSessionId: committedSessionId } : {}),
  };
}

/**
 * Commit the durable half of an approval-mode transition. The approval-mode
 * setter orders it against the live runtimes; nothing else writes the mode.
 * `not_found` is tolerated for the same reasons as a settings patch.
 */
async function commitCanonicalApprovalMode(
  projectId: string,
  worktreeId: string,
  chatId: string,
  approvalMode: ApprovalMode,
): Promise<void> {
  const result = await dispatchCanonicalChatCommand({
    schemaVersion: 1,
    commandId: `approval-mode-${randomUUID()}`,
    projectId,
    worktreeId,
    command: { type: 'chat.set_approval_mode', tabId: chatId, approvalMode },
  });
  if (
    result.outcome !== 'applied' &&
    result.outcome !== 'already_applied' &&
    result.outcome !== 'not_found'
  ) {
    throw new Error(
      `Canonical approval mode change was ${result.outcome}: ${result.reason ?? 'unknown reason'}`,
    );
  }
}

interface CoreModelChangeCommit {
  commandId: string;
  commit: (request: ChatCommandRequest) => Promise<ChatCommandResult>;
  expectedRevision?: number;
  expectedTabRevision?: number;
  origin?: 'desktop' | 'portal';
  onCommitted: (result: ChatCommandResult) => void;
}

async function commitCanonicalModelChange(
  projectId: string,
  worktreeId: string,
  chatId: string,
  model: ChatModel,
  settings?: NormalizedModelSettings,
  notice?: ModelChangeRequest['notice'],
  executionHarness?: ModelChangeRequest['executionHarness'],
  providerType = requireProviderForModel(model),
  preserveModelSelectionMode = false,
  autoRoutedMessageId?: string,
  core?: CoreModelChangeCommit,
  /** A remote caller's pairing, checked again as the change publishes. */
  canCommitSettings?: () => boolean,
  /** The provider a remote caller's change was decided on. */
  expectedProviderType?: AgentProviderType,
  /** A remote caller's change that wasn't confirmed as a provider switch. */
  requireProviderSwitchConfirmation = false,
  legacyCodexEffort = false,
  getWindow?: () => BrowserWindow | null,
): Promise<{ result: ChatCommandResult; daemonRouted: boolean }> {
  const request: ChatCommandRequest = {
    schemaVersion: 1,
    commandId: core?.commandId ?? `model-${randomUUID()}`,
    projectId,
    worktreeId,
    ...(core?.expectedRevision === undefined
      ? {}
      : { expectedRevision: core.expectedRevision }),
    ...(core?.expectedTabRevision === undefined
      ? {}
      : { expectedTabRevision: core.expectedTabRevision }),
    ...(core?.origin === undefined ? {} : { origin: core.origin }),
    command: {
      type: 'chat.set_model',
      tabId: chatId,
      model,
      executionHarness,
      providerType,
      settings,
      notice,
      ...(preserveModelSelectionMode
        ? { preserveModelSelectionMode: true as const }
        : {}),
      ...(autoRoutedMessageId ? { autoRoutedMessageId } : {}),
    },
  };
  if (core) {
    const result = await core.commit(request);
    core.onCommitted(result);
    return { result, daemonRouted: false };
  }
  const remoteGuards: ChatCommandExecutionOptions = {
    ...(legacyCodexEffort ? { legacyCodexEffort: true } : {}),
    ...(canCommitSettings ? { canCommitSettings } : {}),
    ...(expectedProviderType ? { expectedProviderType } : {}),
    ...(requireProviderSwitchConfirmation
      ? { requireProviderSwitchConfirmation: true as const }
      : {}),
  };
  const guarded = Object.keys(remoteGuards).length > 0;
  let daemonRouted = false;
  const publishGuard =
    canCommitSettings || getWindow
      ? registerChatModelChangePublishGuard({
          ...(canCommitSettings ? { canCommit: canCommitSettings } : {}),
          ...(getWindow ? { getWindow } : {}),
        })
      : undefined;
  let result: ChatCommandResult;
  try {
    result = await dispatchCanonicalChatCommand(
      request,
      guarded ? remoteGuards : undefined,
      false,
      {
        ...(publishGuard ? { publishGuardId: publishGuard.id } : {}),
        onDaemonRouted: () => {
          daemonRouted = true;
        },
      },
    );
  } finally {
    publishGuard?.dispose();
  }
  // A remote caller's guarded refusal is its answer, not a failure.
  if (guarded && result.outcome === 'rejected') return { result, daemonRouted };
  if (
    result.outcome !== 'applied' &&
    result.outcome !== 'already_applied' &&
    result.outcome !== 'not_found'
  ) {
    throw new Error(
      `Canonical model change was ${result.outcome}: ${result.reason ?? 'unknown reason'}`,
    );
  }
  return { result, daemonRouted };
}

async function readCanonicalChatTab(
  projectId: string,
  worktreeId: string,
  chatId: string,
  includeTranscript = false,
  /** Throw a failed read instead of answering it as a missing chat. */
  failClosed = false,
): Promise<PersistedChatTab | undefined> {
  try {
    const admitted = getAdmittedChatStateService();
    if (admitted) {
      const tabs = await admitted.getCompatibilityTabs(
        { projectId, worktreeId },
        includeTranscript
          ? { chatIds: [chatId], fullTranscript: true }
          : undefined,
      );
      return tabs.tabs.find((tab) => tab.id === chatId);
    }
    const port =
      getChatStateCommandPort() ??
      chatCommandRuntime?.dispatcher.daemonChatStatePort;
    if (!port) return undefined;
    const snapshot = await port.getState({ projectId, worktreeId });
    return snapshot.tabsFile.tabs.find((tab) => tab.id === chatId);
  } catch (error) {
    if (failClosed) throw error;
    return undefined;
  }
}

/**
 * A daemon-route send's saved chat, for its approval mode. Throws when the
 * chat can't be read or isn't there, so the send asks instead of taking the
 * workspace default (CAN-9909).
 */
async function readDaemonSendTab(chat: {
  projectId: string;
  worktreeId: string;
  chatId: string;
}): Promise<PersistedChatTab> {
  const tab = await readCanonicalChatTab(
    chat.projectId,
    chat.worktreeId,
    chat.chatId,
    false,
    true,
  );
  if (!tab) throw new Error('The chat for this message could not be read.');
  return tab;
}

/** Another device's send, pinned as a remote model change (CAN-8210). */
type RemoteSendPin = { canCommit?: ChatPairingCheck };

/**
 * The one decision for another device's send that carries a model or Auto
 * (CAN-8169, CAN-8210). An older Remote Control window sends its own settings
 * with each message. On a started chat a send may change the model only
 * within the saved provider and harness, as its `chat:model-change` may, and
 * may run Auto only where the saved chat is on Auto or Auto keeps it on its
 * provider. It reads the chat once under the model-change lock, before the
 * send changes anything else, and writes nothing. The send's model pin runs
 * later in the send body, as a remote model change, whose commit refuses a
 * chat that moved or started since (`pinSendModelLocked`).
 */
async function decideRemoteSend(
  req: ChatSendMessageRequest,
): Promise<{ refusal: string; readError?: unknown } | null> {
  return withModelChangeLock(
    buildSessionKey(req.projectId, req.worktreeId, req.chatId),
    async () => {
      let tab: PersistedChatTab | undefined;
      try {
        tab = await readCanonicalChatTab(
          req.projectId,
          req.worktreeId,
          req.chatId,
          false,
          true,
        );
      } catch (readError) {
        // A chat that can't be read refuses the send (fails closed).
        return { refusal: REMOTE_SEND_READ_REFUSAL, readError };
      }
      // Only a chat that is missing, file-backed or not started yet skips
      // the settings check.
      const refusal =
        !tab || tab.kind === 'file' || !chatTabHasStarted(tab)
          ? null
          : sendSettingsRefusal(req, tab);
      return refusal === null ? null : { refusal };
    },
  );
}

/**
 * The answer to another device's refused send: `refusedSend` for a
 * controller that reads it, else a failed call, which a controller that
 * would take `refusedSend` for an accepted send shows as unsent. A chat
 * that couldn't be read fails that call with the read's own error, as it
 * did before CAN-8210, not with the provider-move copy.
 */
function remoteSendRefusalResult(
  event: IpcMainInvokeEvent | undefined,
  decision: { refusal: string; readError?: unknown },
): ChatSendMessageResult {
  const { refusal } = decision;
  if (!event || !remoteBridgeReadsSendRefusal(event.sender)) {
    if ('readError' in decision) throw decision.readError;
    throw classifyError(
      new Error(refusal),
      'input.remote_provider_move_refused',
    );
  }
  return {
    refusedSend: { code: 'remote_provider_move_refused', message: refusal },
  };
}

/**
 * The answer to a send refused before anything was saved because the
 * background service wasn't answering (CAN-6986): `refusedSend`, so the
 * composer takes the draft back, or a failed call for another device that
 * can't read it and would take it for an accepted send.
 */
async function backgroundServiceRefusalResult(
  event: IpcMainInvokeEvent | undefined,
): Promise<ChatSendMessageResult> {
  // currentSecurityPolicy never throws, so the refusal always answers.
  const message = backgroundServiceRefusalMessage(
    await currentSecurityPolicy(),
  );
  if (
    event &&
    resolveRemoteBridgeSender(event.sender) !== null &&
    !remoteBridgeReadsSendRefusal(event.sender)
  )
    throw classifyError(new Error(message), 'external.service_unavailable');
  return {
    refusedSend: {
      code: 'background_service_unavailable',
      message,
    },
  };
}

/**
 * The answer to a send refused before anything was saved because main
 * hasn't read the model harness assignments (CAN-4706): `refusedSend`, so
 * the composer takes the draft back, or a failed call for another device
 * that can't read it and would take it for an accepted send.
 */
function modelHarnessAssignmentsRefusalResult(
  event: IpcMainInvokeEvent | undefined,
  refusal: ModelHarnessAssignmentsRefusedBeforeSaveError,
): ChatSendMessageResult {
  if (
    event &&
    resolveRemoteBridgeSender(event.sender) !== null &&
    !remoteBridgeReadsSendRefusal(event.sender)
  )
    throw classifyError(
      new Error(refusal.message),
      'external.service_unavailable',
    );
  return {
    refusedSend: {
      code: 'model_harness_assignments_unavailable',
      message: refusal.message,
    },
  };
}

/**
 * A turn that could not start after its prompt was saved, as when the
 * background service stopped between the send's check and its turn
 * (CAN-6986): the ordinary send failure, with the prompt kept, never a defect.
 */
function turnCouldNotStart(error: unknown): boolean {
  let current = error;
  for (let level = 0; level < 5; level++) {
    if (current instanceof TurnWorkerUnavailableError) return true;
    if (
      typeof current !== 'object' ||
      current === null ||
      !('cause' in current)
    )
      return false;
    current = current.cause;
  }
  return false;
}

function sendSettingsRefusal(
  req: ChatSendMessageRequest,
  tab: PersistedChatTab,
): string | null {
  if (req.modelSelectionMode === 'auto') {
    const autoRefusal =
      tab.modelSelectionMode === 'auto' ? null : remoteAutoTurnOnRefusal(tab);
    // A model the Auto send names runs as sent when Auto picks nothing, so
    // it is checked as a named model too.
    if (autoRefusal !== null || req.model === undefined) return autoRefusal;
  }
  // A bare Agent the chat is pinned to keeps that pin, as the send's model
  // pin does. Any other bare Agent has no provider until the send pins it, so
  // it is refused whatever the saved harness (fails closed, CAN-8195).
  let model = req.model ?? tab.model;
  if (req.model !== undefined && isInheritingAgentModel(req.model)) {
    if (
      tab.model === undefined ||
      parseAgentRouteModelId(tab.model)?.agentId !== req.model
    )
      return REMOTE_SEND_PROVIDER_REFUSAL;
    model = tab.model;
  }
  if (!model) return null;
  const savedProvider =
    tab.providerType ??
    (tab.model ? getProviderForModel(tab.model) : undefined);
  const savedHarness =
    tab.executionHarness ??
    inferLegacyExecutionHarness({
      model: tab.model,
      providerType: tab.providerType,
      hasStarted: true,
    });
  const harness =
    req.executionHarness ??
    (model === tab.model
      ? savedHarness
      : resolveChatModelChangeHarness(tab, model));
  // The provider the send's model runs on, not the one it claims: the
  // send's model pin follows the model and harness.
  const provider =
    model === tab.model && req.executionHarness === undefined
      ? savedProvider
      : harness
        ? getProviderForChatModel(model, harness)
        : getProviderForModel(model);
  // Both views must keep the saved provider: the one the model and harness
  // name, and the one dispatch will run the turn on.
  return provider === savedProvider &&
    namedModelTurnProvider(model, req.providerType) === savedProvider &&
    (savedHarness === undefined || harness === savedHarness)
    ? null
    : REMOTE_SEND_PROVIDER_REFUSAL;
}

async function normalizeCanonicalModelSelection(
  req: ModelChangeRequest,
  previousTab: PersistedChatTab,
  model: ChatModel,
  options: { interfaceModeOverride?: ChatInterfaceMode | null } = {},
): Promise<NormalizedModelSettings> {
  const selectedHarness = resolveChatModelChangeHarness(
    previousTab,
    model,
    req.executionHarness,
  );
  const providerType =
    getProviderForChatModel(model, selectedHarness) ??
    requireProviderForModel(model);
  const previousProviderType =
    previousTab.providerType ??
    (previousTab.model ? getProviderForModel(previousTab.model) : undefined);
  const providerChanged = previousProviderType !== providerType;
  const executionHarness =
    resolveChatModelChangeHarness(previousTab, model, req.executionHarness) ??
    getExecutionHarnessForModel(model) ??
    providerType;
  const preferences = await readPreferencesFile().catch(() => null);
  const providerDefaults =
    isBotProjectId(req.projectId) || isCoworkWorkspace(req.projectId)
      ? preferences?.defaultChatModelByProvider[providerType]
      : preferences?.defaultWorktreeModelByProvider[providerType];
  const thinkingLevel = normalizeThinkingForProvider(
    (providerChanged ? providerDefaults?.thinkingLevel : undefined) ??
      previousTab.modelConfig?.thinkingLevel ??
      previousTab.thinkingLevel ??
      'high',
    providerType,
  );
  // A provider change drops the previous provider's config. The shared
  // resolver then reads the tab's retained Codex speed (kept while the chat
  // ran another provider) before the new provider's default record.
  const modelConfig = resolveProviderModelConfig(
    executionHarness,
    {
      thinkingLevel,
      modelConfig: {
        ...(providerChanged ? {} : previousTab.modelConfig),
        thinkingLevel,
        ...(providerChanged && isCodexSpeed(previousTab.retainedCodexSpeed)
          ? { speed: previousTab.retainedCodexSpeed }
          : {}),
      },
      codexFastModeEnabled: providerChanged
        ? undefined
        : previousTab.codexFastModeEnabled,
    },
    preferences?.providerModelConfigDefaults,
  );

  let interfaceMode =
    options.interfaceModeOverride !== undefined
      ? options.interfaceModeOverride
      : (previousTab.interfaceMode ?? null);
  if (options.interfaceModeOverride === undefined) {
    if (
      providerType !== 'claude' ||
      executionHarness !== 'claude' ||
      req.projectId === PIPELINE_EDITOR_PROJECT_ID
    ) {
      interfaceMode = null;
    } else if (
      providerChanged &&
      (previousTab.transcript?.messageCount ??
        previousTab.transcript?.committedMessageCount ??
        previousTab.messages.length) === 0 &&
      preferences
    ) {
      const effectivePreferences =
        getEffectiveClaudeChatModePreferences(preferences);
      const defaultInterfaceMode = isBotProjectId(req.projectId)
        ? effectivePreferences.defaultAppAdvisorInterfaceMode
        : isCoworkWorkspace(req.projectId)
          ? effectivePreferences.defaultStandaloneChatInterfaceMode
          : effectivePreferences.defaultChatInterfaceMode;
      interfaceMode =
        getPersistedClaudeChatInterfaceMode(defaultInterfaceMode) ?? null;
    }
  }

  return {
    thinkingLevel: modelConfig.thinkingLevel,
    modelConfig,
    codexFastModeEnabled: modelConfig.fastMode,
    interfaceMode,
  };
}

/**
 * Settle a desktop send's model before it is queued: the request's model, else
 * the chat's stored one. A bare Agent on the default model is pinned on the
 * chat under the model-change lock, so a concurrent model change cannot mix
 * its provider into this turn and later turns keep the route.
 */
async function prepareSendModel(
  req: ChatSendMessageRequest,
  getWindow: () => BrowserWindow | null,
  remote?: RemoteSendPin,
): Promise<ChatSendMessageRequest> {
  if (req.modelSelectionMode === 'auto') return req;
  return withModelChangeLock(
    buildSessionKey(req.projectId, req.worktreeId, req.chatId),
    async () =>
      pinSendModelLocked(
        req,
        getWindow,
        await readCanonicalChatTab(req.projectId, req.worktreeId, req.chatId),
        remote,
      ),
  ).catch((error: unknown): never => {
    if (
      isPipelineEditorTurnTarget(req.projectId, req.worktreeId) &&
      error instanceof AgentModelSelectionError
    )
      throw new WorkflowChatSendRefusedError(error.message);
    throw error;
  });
}

function resolveComposerModel(
  req: ChatSendMessageRequest,
  tab: PersistedChatTab | undefined,
): Promise<ChatModel | undefined> {
  return resolveSendModelPin(req.projectId, tab?.model, req.model, {
    worktreeId: req.worktreeId,
    chatId: req.chatId,
    executionHarness:
      req.executionHarness ??
      (req.model && req.model !== tab?.model
        ? getExecutionHarnessForModel(req.model)
        : tab?.executionHarness),
  });
}

function composerSelection(
  req: ChatSendMessageRequest,
  tab: PersistedChatTab | undefined,
  model: ChatModel | undefined,
): Parameters<typeof admitCodexPersistentPrompt>[2] {
  const selected = model ?? req.model ?? tab?.model;
  const sameModel = selected === tab?.model;
  return {
    model: selected,
    providerType:
      (sameModel ? tab?.providerType : undefined) ??
      (selected ? getProviderForModel(selected) : undefined) ??
      req.providerType,
    executionHarness:
      (sameModel ? tab?.executionHarness : undefined) ??
      (selected ? getExecutionHarnessForModel(selected) : undefined),
    modelSelectionMode: req.modelSelectionMode ?? tab?.modelSelectionMode,
    aiCreditsRouting: tab?.aiCreditsRouting ?? req.aiCreditsRouting,
    subscriptionBillingOverride:
      tab?.subscriptionBillingOverride ?? req.subscriptionBillingOverride,
  };
}

type ComposerPrompt = Awaited<ReturnType<typeof admitCodexPersistentPrompt>>;

function withComposerPrompt(
  req: ChatSendMessageRequest,
  prompt: ComposerPrompt,
): ChatSendMessageRequest {
  if (!prompt) return req;
  return {
    ...req,
    ...prompt,
    modelConfig: { ...req.modelConfig, ...prompt.turnOverride.modelConfig },
  };
}

/**
 * A send's model pin on the chat read under the model-change lock. A remote
 * send's pin commits only while its pairing holds (`canCommit`).
 */
async function pinSendModelLocked(
  req: ChatSendMessageRequest,
  getWindow: () => BrowserWindow | null,
  tab: PersistedChatTab | undefined,
  remote?: RemoteSendPin,
): Promise<ChatSendMessageRequest> {
  const model = await resolveComposerModel(req, tab);
  const verifyPrompt = persistentPromptProof(req);
  if (verifyPrompt) verifyPrompt(composerSelection(req, tab, model));
  if (model === undefined) return withoutUnpinnedHarnessEcho(req, tab);
  // A chat with no tab yet (a browser-minted Portal chat) is created on
  // this route when its turn dispatches.
  if (!tab) {
    return {
      ...req,
      model,
      providerType: getProviderForModel(model) ?? req.providerType,
      executionHarness: resolveFreshPinHarness(model, {
        intent: 'send-preparation',
      }),
    };
  }
  if (tab.model !== model) {
    assertWritableScope(req.projectId);
    const changed = await changeChatModelLocked(
      {
        projectId: req.projectId,
        worktreeId: req.worktreeId,
        chatId: req.chatId,
        model,
      },
      getWindow,
      remote
        ? {
            remote: true,
            legacyCodexEffort: req.legacyCodexEffort,
            ...(remote.canCommit ? { canCommit: remote.canCommit } : {}),
          }
        : {},
    );
    if (!changed) {
      assertChatPairingAuthorized(remote?.canCommit);
      throw new Error(
        `Couldn't start ${getModelDisplayName(model)}. Choose a model and send again.`,
      );
    }
  }
  const pinned = await readCanonicalChatTab(
    req.projectId,
    req.worktreeId,
    req.chatId,
  );
  if (verifyPrompt) {
    if (!pinned || pinned.model !== model)
      throw new PersistentSettingsRefusal();
    verifyPrompt(pinned);
  }
  return {
    ...req,
    model,
    providerType:
      pinned?.providerType ?? getProviderForModel(model) ?? req.providerType,
    executionHarness:
      pinned?.executionHarness ??
      resolveFreshPinHarness(model, { intent: 'send-preparation' }),
  };
}

/**
 * Apply the canonical model-change path used by both the desktop picker and
 * remote App Advisor. Keeping the policy, harness lock, active-session update,
 * and durable tab mutation behind one function prevents the portal from
 * acknowledging a selection the desktop would have refused.
 */
export async function changeChatModel(
  req: ModelChangeRequest,
  getWindow: () => BrowserWindow | null = () => null,
  options: {
    interfaceModeOverride?: ChatInterfaceMode | null;
    preserveModelSelectionMode?: boolean;
    /** Main-only: stamp this user message with the model Auto picked. */
    autoRoutedMessageId?: string;
    core?: CoreModelChangeCommit;
    /** The request came from another device's controller (CAN-7868). */
    remote?: boolean;
    /** That controller is a one-window session (CAN-7854). */
    oneWindow?: boolean;
    legacyCodexEffort?: boolean;
    /**
     * A remote caller's pairing, checked right before the change commits:
     * one unpaired while the change waited changes nothing (CAN-7868).
     */
    canCommit?: () => boolean;
  } = {},
): Promise<boolean> {
  assertWritableScope(req.projectId);
  return withModelChangeLock(
    buildSessionKey(req.projectId, req.worktreeId, req.chatId),
    () => changeChatModelLocked(req, getWindow, options),
  );
}

/** `core.chat.update`'s model route (CAN-4110 D5): the picker's checks and effects under the caller's command id. */
export async function changeChatModelThroughCore(
  change: CoreChatModelChange,
  port: ChatStateCommandPort,
  getWindow: () => BrowserWindow | null,
): Promise<ChatCommandResult> {
  const { projectId, worktreeId, chatId } = change.target;
  let committed: ChatCommandResult | undefined;
  let refusal: string | undefined;
  try {
    await changeChatModel(
      {
        projectId,
        worktreeId,
        chatId,
        model: change.model,
        ...(change.executionHarness === undefined
          ? {}
          : { executionHarness: change.executionHarness }),
        ...(change.notice === undefined ? {} : { notice: change.notice }),
      },
      getWindow,
      {
        core: {
          commandId: change.commandId,
          commit: (request) => port.command(request),
          ...(change.expectedRevision === undefined
            ? {}
            : { expectedRevision: change.expectedRevision }),
          ...(change.expectedTabRevision === undefined
            ? {}
            : { expectedTabRevision: change.expectedTabRevision }),
          ...(change.origin === undefined ? {} : { origin: change.origin }),
          onCommitted: (result) => {
            committed = result;
          },
        },
      },
    );
  } catch (error) {
    if (!(error instanceof AgentModelSelectionError)) throw error;
    refusal = error.message;
  }
  if (committed) return committed;
  return {
    commandId: change.commandId,
    revision: (await port.getState({ projectId, worktreeId })).revision,
    outcome: 'rejected',
    reason: refusal ?? 'The model is not available for this chat.',
  };
}

async function changeChatModelLocked(
  req: ModelChangeRequest,
  getWindow: () => BrowserWindow | null,
  options: {
    interfaceModeOverride?: ChatInterfaceMode | null;
    preserveModelSelectionMode?: boolean;
    autoRoutedMessageId?: string;
    core?: CoreModelChangeCommit;
    remote?: boolean;
    oneWindow?: boolean;
    legacyCodexEffort?: boolean;
    canCommit?: () => boolean;
  },
): Promise<boolean> {
  const requestedModel = await pinInheritingAgentToDestination(
    req.model,
    req.projectId,
  );
  const model = requestedModel ? resolveKnownModel(requestedModel) : undefined;
  if (!model) {
    return false;
  }
  // A one-window controller's confirmed switch names the harness it was
  // confirmed for (CAN-8352); without one, this computer's assignment could
  // move the chat to another harness than the person agreed to. A separate
  // window's picker may name none, and keeps the behaviour it had.
  if (
    options.remote &&
    options.oneWindow === true &&
    req.providerSwitchConfirmed === true &&
    req.executionHarness === undefined
  )
    return false;
  const previousTab = await readCanonicalChatTab(
    req.projectId,
    req.worktreeId,
    req.chatId,
  );
  const selectedHarness = resolveChatModelChangeHarness(
    previousTab,
    model,
    req.executionHarness,
  );
  if (!selectedHarness || !supportsChatHarnessChoice(model, selectedHarness))
    return false;
  await assertAgentModelAdmission(model, {
    projectId: req.projectId,
    worktreeId: req.worktreeId,
    chatId: req.chatId,
    executionHarness: selectedHarness,
  });
  // A started chat switches between these providers in place, carrying its
  // history (CAN-6445); only other pairs stay locked to the chat's harness.
  const previousProvider =
    previousTab?.providerType ??
    (previousTab?.model ? getProviderForModel(previousTab.model) : undefined);
  const selectedProvider = getProviderForChatModel(model, selectedHarness);
  const switchesInPlace = canSwitchProviderInPlace(
    previousProvider,
    selectedProvider,
  );
  // The saved chat's harness, once it has a conversation.
  const startedHarness =
    previousTab && chatTabHasStarted(previousTab)
      ? (previousTab.executionHarness ??
        inferLegacyExecutionHarness({
          model: previousTab.model,
          providerType: previousTab.providerType,
          hasStarted: true,
        }))
      : undefined;
  // A remote caller never names the lock (CAN-7868): it would lift it by
  // naming the new harness, or by leaving it out with no live session to
  // check. The saved chat decides. Every move of a started chat to another
  // provider, an in-place one that seeds it with the transcript included,
  // takes an explicit confirmation, as the person's own confirm does. The
  // confirmation lifts the lock only for a move to another provider.
  const lockedHarness = options.remote
    ? req.providerSwitchConfirmed === true &&
      previousProvider !== selectedProvider
      ? undefined
      : startedHarness
    : (req.lockedHarness ??
      (options.core && !switchesInPlace ? startedHarness : undefined));
  // A started chat can also change provider on the same harness (Ollama on
  // Codex's): for a remote caller that move takes the confirmation too.
  if (
    options.remote &&
    req.providerSwitchConfirmed !== true &&
    startedHarness !== undefined &&
    previousProvider !== undefined &&
    previousProvider !== selectedProvider
  )
    return false;
  // Nor while the chat's managed terminal runs a turn, which the chat
  // runtime doesn't record: the move would park its session mid-turn.
  if (
    options.remote &&
    previousProvider !== selectedProvider &&
    (await hasLiveClaudeTerminalTurn(req))
  )
    return false;
  if (
    ((selectedHarness === 'copilot' || selectedHarness === 'opencode') &&
      (req.projectId === PIPELINE_EDITOR_PROJECT_ID ||
        req.projectId === PLAN_EXPLORE_CHAT_PROJECT_ID ||
        req.projectId === CODE_REVIEW_CHAT_PROJECT_ID)) ||
    (selectedHarness === 'cursor' &&
      req.projectId === PLAN_EXPLORE_CHAT_PROJECT_ID)
  )
    return false;
  if (selectedHarness === 'cursor' && !(await isCursorRuntimeAvailable())) {
    return false;
  }
  if (
    selectedHarness === 'cursor' &&
    (req.projectId === PIPELINE_EDITOR_PROJECT_ID ||
      req.projectId === CODE_REVIEW_CHAT_PROJECT_ID)
  ) {
    const { readCursorAccount } = await import('../cursor/connection');
    try {
      if (!(await readCursorAccount(AbortSignal.timeout(20_000)))) return false;
    } catch {
      return false;
    }
  }
  if (selectedHarness === 'copilot' && !(await isCopilotRuntimeAvailable()))
    return false;
  if (selectedHarness === 'opencode') {
    await assertOpenCodeSelectionAvailable({
      model,
      session: {
        projectId: req.projectId,
        worktreeId: req.worktreeId,
        chatId: req.chatId,
      },
    });
  }
  const workOwner = await resolveAiCreditsScopeOwner({
    kind: 'work',
    projectId: req.projectId,
    worktreeId: req.worktreeId,
    chatId: req.chatId,
  });
  if (await isModelBlockedByStoredPolicy(model, workOwner)) {
    // `chatModelChange` resolves to a bare boolean, so a policy denial is
    // indistinguishable on the wire from "unknown model" or "provider
    // change not allowed" below. Record the same `model_policy_refused`
    // session diagnostic the session gate and the pipeline runtime emit.
    getExecutionObservabilityIngest().recordSessionDiagnostic({
      version: 1,
      timestamp: new Date().toISOString(),
      kind: 'model_policy_refused',
      sessionKey: buildSessionKey(req.projectId, req.worktreeId, req.chatId),
      projectId: req.projectId,
      worktreeId: req.worktreeId,
      chatId: req.chatId,
      providerType: requireProviderForModel(model),
      model,
    });
    return false;
  }
  const gatewayCheck = await checkModelGatewayRoute(model, workOwner);
  if (!gatewayCheck.ok) {
    return false;
  }
  if (
    !isProviderChangeAllowed(
      req.projectId,
      req.worktreeId,
      req.chatId,
      model,
      lockedHarness,
      selectedHarness,
      { recyclesActiveSession: switchesInPlace },
    )
  ) {
    return false;
  }
  // A queued hook chat pins the new model's harness after this change is
  // saved (updateQueuedHookChatModel): a pin that would be refused while the
  // assignments are unread (CAN-4706) refuses the change before it is saved.
  if (hasQueuedHookChat(req))
    resolveFreshPinHarness(model, { intent: 'hook-queue-model-change' });
  const selectedProviderType =
    selectedProvider ?? requireProviderForModel(model);
  const settings = previousTab
    ? await normalizeCanonicalModelSelection(req, previousTab, model, options)
    : undefined;
  if (
    switchesInPlace &&
    (previousProvider === 'antigravity' ||
      selectedProviderType === 'antigravity') &&
    sessionHasActiveTurnOrNativeWork(req.projectId, req.worktreeId, req.chatId)
  )
    return false;
  if (options.canCommit && !options.canCommit()) return false;
  const { result: committed, daemonRouted } = await commitCanonicalModelChange(
    req.projectId,
    req.worktreeId,
    req.chatId,
    model,
    settings,
    req.notice,
    req.executionHarness,
    selectedProviderType,
    options.preserveModelSelectionMode === true,
    options.autoRoutedMessageId,
    options.core,
    options.canCommit,
    options.remote ? previousProvider : undefined,
    options.remote && req.providerSwitchConfirmed !== true,
    options.legacyCodexEffort,
    getWindow,
  );
  // A remote caller's change refused as it published (its pairing went, or
  // the chat moved or started meanwhile) answers false, as any refusal does.
  // So does a chat removed before the write: a chat that still exists
  // always answers applied, and a remote change never replays. A send's
  // guarded Auto route never touches the live session either (CAN-9216).
  if ((options.remote || options.canCommit) && committed.outcome !== 'applied')
    return false;
  if (options.core) {
    if (committed.outcome === 'conflict' || committed.outcome === 'rejected')
      return false;
    if (
      committed.outcome === 'already_applied' &&
      isModelChangeSuperseded(
        await readCanonicalChatTab(req.projectId, req.worktreeId, req.chatId),
        model,
      )
    )
      return true;
  }
  // When core-daemon committed this `chat.set_model`, its `owner.chat.modelChange.apply`
  // hook already ran the post-commit live-session and hook-queue effects once on `applied`.
  if (daemonRouted) return true;
  await updateQueuedHookChatModel({
    projectId: req.projectId,
    worktreeId: req.worktreeId,
    chatId: req.chatId,
    model,
  });
  const session = getSession(req.projectId, req.worktreeId, req.chatId);
  if (
    session &&
    !sessionHasActiveTurnOrNativeWork(req.projectId, req.worktreeId, req.chatId)
  ) {
    const currentSelectedModel = getSessionSelectedModel(
      req.projectId,
      req.worktreeId,
      req.chatId,
    );
    const activeProvider = getSessionProviderType(
      req.projectId,
      req.worktreeId,
      req.chatId,
    );
    if (
      isAgentModel(model) ||
      isAgentModel(currentSelectedModel) ||
      (activeProvider !== undefined && activeProvider !== selectedProviderType)
    ) {
      // A model or provider switch recycles the session, not the chat.
      await destroySession(req.projectId, req.worktreeId, req.chatId, {
        retainDelegations: true,
      });
    } else {
      await session.setModel(model);
      updateSessionModel(
        buildSessionKey(req.projectId, req.worktreeId, req.chatId),
        model,
      );
      updateSessionTurnSettingsModel(
        req.projectId,
        req.worktreeId,
        req.chatId,
        model,
      );
    }
  }
  getChatQueueService().refreshRestartHold({
    projectId: req.projectId,
    worktreeId: req.worktreeId,
    chatId: req.chatId,
  });

  const standaloneChatProjectId = resolveStandaloneChatProjectId(
    req.projectId,
    req.worktreeId,
  );
  if (standaloneChatProjectId) {
    sendToWindow(getWindow(), IPC_CHANNELS.standaloneChatMetaUpdated, {
      projectId: standaloneChatProjectId,
      chatId: req.chatId,
      providerType: selectedProviderType,
    });
  }
  return true;
}

type ChatSendMessageHandler = (
  event: IpcMainInvokeEvent | undefined,
  request: ChatSendMessageRequest,
  /** Host-only queue capability; IPC never supplies it. */
  authorization?: AuthorizedChatDispatch,
  canCommit?: ChatPairingCheck,
  /** Another device's send its decision passed: it pins as a remote model change (CAN-8210). */
  remoteSend?: boolean,
  /** Host-only: called as a Bot, Cowork or editor prompt is handed off (CAN-9964). */
  onTurnAccepted?: () => void,
  prompt?: ComposerPrompt,
  /**
   * Host-only (CAN-10162 C1c): the set `chat:send-message` kept for a Bot
   * tool call's send from this computer's own app window. It is added as the
   * main-owned `botModeOrigins` after the untrusted-input check.
   */
  keptBotModeOrigins?: BotModeOrigins,
) => Promise<ChatSendMessageResult>;

const autoRoutingNotices = new Map<string, string>();

function autoRoutingKey(request: {
  projectId: string;
  worktreeId: string;
  chatId: string;
}): string {
  return `${request.projectId}\u0000${request.worktreeId}\u0000${request.chatId}`;
}

function autoRoutingTurnKey(
  request: Pick<
    ChatSendMessageRequest,
    'projectId' | 'worktreeId' | 'chatId' | 'userMessageId'
  >,
): string {
  return `${autoRoutingKey(request)}\u0000${request.userMessageId}`;
}

/**
 * Captures the live pairing guard synchronously at IPC entry before any await
 * so closing a remote bridge mid-call can never fall back to local authority.
 */
/** The sending computer's name, from this computer's pairing record (CAN-7947). */
function remoteHoldOwnerOption(sender: { id: number }): {
  remoteHoldOwner?: string;
} {
  const remoteHoldOwner = remoteBridgeHoldOwner(sender);
  return remoteHoldOwner ? { remoteHoldOwner } : {};
}

function remoteSenderLabelOption(sender: { id: number }): {
  remoteSenderLabel?: string;
} {
  const remoteSenderLabel = remoteBridgeSenderLabel(sender);
  return remoteSenderLabel ? { remoteSenderLabel } : {};
}

/**
 * Another computer's send names the pending system instructions it saw only
 * by id (CAN-9188): their text comes from this computer's own stored chat,
 * and an id it doesn't store is dropped. A failed read drops them all.
 */
async function withStoredPendingSystemInstructions(
  req: ChatSendMessageRequest,
): Promise<ChatSendMessageRequest> {
  const { pendingSystemInstructions: requested, ...rest } = req;
  if (!requested?.length) return rest;
  const named = new Set(requested.map(({ id }) => id));
  const stored = (
    await readCanonicalChatTab(req.projectId, req.worktreeId, req.chatId)
  )?.pendingSystemInstructions?.filter(({ id }) => named.has(id));
  return stored?.length
    ? { ...rest, pendingSystemInstructions: structuredClone(stored) }
    : rest;
}

/**
 * Another computer's send resumes only a provider session this computer
 * stores for the chat, with this computer's instruction snapshot (CAN-9343).
 * A send that names no session starts fresh, as its window chose, as does
 * one that would resume an unsent fork's source without forking it.
 */
async function withStoredProviderSession(
  req: ChatSendMessageRequest,
): Promise<ChatSendMessageRequest> {
  const next = { ...req };
  delete next.sdkSessionId;
  delete next.globalInstructionsSnapshot;
  if (req.sdkSessionId === undefined) return next;
  // A failed read refuses the send rather than starting the chat fresh.
  const stored = await readCanonicalChatTab(
    req.projectId,
    req.worktreeId,
    req.chatId,
    false,
    true,
  );
  const sdkSessionId =
    req.sdkSessionId === stored?.claudeTerminal?.sdkSessionId
      ? req.sdkSessionId
      : stored?.sdkSessionId;
  if (sdkSessionId === undefined) return next;
  const pendingFork =
    sdkSessionId === stored?.sdkSessionId &&
    stored?.claudeForkSessionOnNextSend === true;
  // An unsent fork stores its source's session: resuming it without forking
  // would continue the source in place, so such a send starts fresh and
  // discloses the lost context, as the window's own fresh fork does.
  if (pendingFork && req.claudeForkSession !== true)
    return { ...next, claudeForkStartsFresh: true };
  // Fork options apply only to a fork this computer still has pending, and a
  // point-in-time fork resumes at this computer's own cutoff (CAN-9357).
  delete next.claudeForkResumeAt;
  if (!pendingFork) {
    delete next.claudeForkSession;
    delete next.claudeForkToolResults;
  } else if (stored?.forkedFrom?.resumePointRequired === true) {
    const transcript = await readCanonicalChatTab(
      req.projectId,
      req.worktreeId,
      req.chatId,
      true,
      true,
    );
    const cutoff =
      transcript &&
      resolveClaudeForkResumePoint(
        transcript.messages,
        stored.forkedFrom.atMessageId,
      );
    if (cutoff === undefined) {
      delete next.claudeForkSession;
      delete next.claudeForkToolResults;
      return { ...next, claudeForkStartsFresh: true };
    }
    next.claudeForkResumeAt = cutoff;
    if (req.claudeForkResumeAt !== cutoff) delete next.claudeForkToolResults;
  } else delete next.claudeForkToolResults;
  next.sdkSessionId = sdkSessionId;
  if (stored?.globalInstructionsSnapshot !== undefined)
    next.globalInstructionsSnapshot = stored.globalInstructionsSnapshot;
  return next;
}

/**
 * A legacy question call's remote-controller settlement options: refusal of
 * secret and person-only questions (CAN-7865) and the live pairing check,
 * captured at entry (CAN-7877).
 */
function remoteQuestionOptions(event: IpcMainInvokeEvent): {
  remoteController?: true;
  remoteInput?: true;
  legacyCodexEffort?: true;
  canCommitSend?: ChatPairingCheck;
} {
  const canCommitSend = captureRemotePairingGuard(event);
  return {
    ...(isRemoteBridgeSender(event.sender)
      ? {
          remoteController: true as const,
          remoteInput: true as const,
          ...(remoteBridgeHasLegacyEffort(event.sender)
            ? { legacyCodexEffort: true as const }
            : {}),
        }
      : {}),
    ...(canCommitSend ? { canCommitSend } : {}),
  };
}

/**
 * The Pipeline Editor is this computer's own editor surface (CAN-7877): another
 * device's send to it is refused before it changes anything, never carried
 * through unchecked. Either sentinel id names it.
 */
function isPipelineEditorChatTarget(req: ChatSendMessageRequest): boolean {
  return (
    req.projectId === PIPELINE_EDITOR_PROJECT_ID ||
    req.worktreeId === PIPELINE_EDITOR_WORKTREE_ID
  );
}

function remotePipelineEditorSendRefusal(): Error {
  return classifyError(
    new Error('The Pipeline Editor takes messages only on this computer.'),
    'input.remote_pipeline_editor_refused',
  );
}

function captureRemotePairingGuard(
  event: IpcMainInvokeEvent | undefined,
  explicit?: ChatPairingCheck,
): ChatPairingCheck | undefined {
  const canCommit =
    explicit ?? (event ? remoteBridgeCommitGuard(event.sender) : undefined);
  assertChatPairingAuthorized(canCommit);
  return canCommit;
}

function withChatScopeActivity(
  handler: ChatSendMessageHandler,
  options: { allowMainOwnedAgentInput?: boolean } = {},
): ChatSendMessageHandler {
  // `runWithScopeActivity` is generic and returns the operation's own value, so
  // the send handler's typed auth refusal (CAN-1814 PR 7) survives the scope
  // lease. Typing this `Promise<void>` would swallow it and the reconnect card
  // would never render.
  return async (
    event,
    request,
    authorization,
    canCommit,
    remoteSend,
    onTurnAccepted,
    prompt,
    keptBotModeOrigins,
  ): Promise<ChatSendMessageResult> => {
    const resolvedCanCommit = captureRemotePairingGuard(
      event,
      canCommit ?? authorization?.canDispatch,
    );
    // Before the scope, root and registry checks, so another device's send
    // gets this refusal and nothing runs first.
    if (
      (resolvedCanCommit !== undefined ||
        (event !== undefined &&
          resolveRemoteBridgeSender(event.sender) !== null)) &&
      isPipelineEditorChatTarget(request)
    )
      throw remotePipelineEditorSendRefusal();
    if (options.allowMainOwnedAgentInput !== true) {
      assertUntrustedChatInput(request);
    }
    assertWritableScope(request.projectId);
    // A legacy plan chat is refused before its scope is opened, so a crafted
    // send neither migrates nor touches its stored transcript.
    assertChatScopeAcceptsTurns(request.projectId, request.worktreeId);
    await assertCoworkChatRootPresent(request.projectId, request.worktreeId);
    assertChatPairingAuthorized(resolvedCanCommit);
    const run = (): Promise<ChatSendMessageResult> =>
      handler(
        event,
        request,
        authorization,
        resolvedCanCommit,
        remoteSend,
        onTurnAccepted,
        prompt,
        keptBotModeOrigins,
      );
    // CAN-6995: under the daemon chat route core-daemon holds the scope for
    // the send and its turn; main never builds its chat state service.
    if (resolveChatMessagingRoute()() === 'daemon') return run();
    return getChatStateService().runWithScopeActivity(
      {
        projectId: request.projectId,
        worktreeId: request.worktreeId,
      },
      run,
    );
  };
}

/** Runtime statuses whose active turn Stop can end. */
const ACTIVE_TURN_STATUSES: ReadonlySet<string> = new Set([
  'starting',
  'streaming',
  'awaiting_input',
  'completing',
]);

/**
 * The user's Stop: settles the chat's turn and broadcasts the cancellation.
 * With `expectedUserMessageId`, stops only while that is the active turn and
 * answers null otherwise (`core.chat.turn.cancel`, CAN-5485).
 */
export async function stopChatForUser(
  req: ChatCancelRequest,
  getWindow: () => BrowserWindow | null,
  expectedUserMessageId?: string,
): Promise<ChatCancelResult | null> {
  assertWritableScope(req.projectId);
  // A Stop for a turn that isn't running opens no storage: the load below
  // would readmit a deleted scope and recreate its store (CAN-7911).
  if (
    expectedUserMessageId !== undefined &&
    captureChatTurnStopWithTurn(req).userMessageId !== expectedUserMessageId
  )
    return null;
  const stateBeforeCancel = await getChatStateService()
    .getState({ projectId: req.projectId, worktreeId: req.worktreeId })
    .catch(() => null);
  const runtimeBeforeCancel = stateBeforeCancel?.runtimeByChatId[req.chatId];
  // The snapshot above is already stale: check the turn the Stop captures
  // now, and stop with that capture, so a newer turn is never stopped.
  let captured: ChatTurnStopContext | undefined;
  if (expectedUserMessageId !== undefined) {
    const stop = captureChatTurnStopWithTurn(req);
    if (stop.userMessageId !== expectedUserMessageId) return null;
    captured = stop.context;
  }
  const tabBeforeCancel = stateBeforeCancel?.tabsFile.tabs.find(
    (tab) => tab.id === req.chatId,
  );
  // Cowork and managed Claude terminal turns have separate event-routing
  // lifecycles and cannot use the native worktree resume coordinator.
  const resumableUserMessageId =
    runtimeBeforeCancel?.activeTurn?.userMessageId &&
    (expectedUserMessageId === undefined ||
      runtimeBeforeCancel.activeTurn.userMessageId === expectedUserMessageId) &&
    ACTIVE_TURN_STATUSES.has(runtimeBeforeCancel.status) &&
    runtimeBeforeCancel.queuedMessageIds.length === 0 &&
    Boolean(tabBeforeCancel?.sdkSessionId) &&
    !isCoworkWorkspace(req.projectId) &&
    !isTerminalBackedInterfaceMode(tabBeforeCancel?.interfaceMode) &&
    !isBotProjectId(req.projectId) &&
    req.projectId !== PIPELINE_EDITOR_PROJECT_ID
      ? runtimeBeforeCancel.activeTurn.userMessageId
      : undefined;
  const resumeService = getStoppedTurnResumeService();
  const pendingResumeOffer = resumableUserMessageId
    ? resumeService.beginOffer(req, resumableUserMessageId)
    : undefined;
  if (!pendingResumeOffer) resumeService.invalidate(req);
  const cancelledData = await stopChatTurn(req, captured);
  sendChatEvent(
    getWindow(),
    req.projectId,
    req.worktreeId,
    req.chatId,
    cancelledData,
  );
  if (
    resumableUserMessageId &&
    pendingResumeOffer &&
    resumeService.completeOffer(req, pendingResumeOffer)
  ) {
    return {
      resumableTurn: { userMessageId: resumableUserMessageId },
    };
  }
  return {};
}

/** Main's auto-archiver acts as its own principal with the chat write grant (CAN-6014). */
const AUTO_ARCHIVE_CALLER: CanopyCallerDescriptor = {
  principalId: 'desktop-main-auto-archive',
  clientInstanceId: 'desktop-main-chat',
  authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
  interfaceKind: 'desktop',
  grants: ['core.chat.write'],
};

function installDesktopChatAutoArchiver(
  runtime: DesktopCanopyRuntimeAccessors | undefined,
): void {
  // Both hook main's chat state service, which a full agent host flip never
  // builds (CAN-9909), so IPC registration goes on to the daemon chat port.
  const chatState = getAdmittedChatStateService();
  if (!chatState) return;
  // Slack work tracking: wake the web after each Orchestrator Slack tab turn.
  // Installed here to share the chat-state handle with the auto-archiver.
  installSlackThreadUpdatesNotifier((listener) =>
    chatState.onTurnStateCommitted(listener),
  );
  // A Linear answer posts when its Bot's turn ends (CAN-10410).
  installBotTriggerReplyTurnWake((listener) =>
    chatState.onTurnStateCommitted(listener),
  );
  installChatAutoArchiver({
    onTurnStateCommitted: (listener) =>
      chatState.onTurnStateCommitted(listener),
    onUnblocked: (listener) =>
      onCommittedArchiveUnblocks(
        (changed) => chatState.subscribe(changed),
        listener,
      ),
    readSnapshot: (scope) => chatState.getCommittedWatcherSnapshot(scope),
    closeBlocked: (target) =>
      chatCloseBlockReason(
        target.projectId,
        target.worktreeId,
        target.chatId,
      ) !== null,
    locked: (target) => {
      const resolved = resolveWorktreeTargetIds(
        target.projectId,
        target.worktreeId,
      );
      return resolved
        ? isSplitLocked(resolved.projectId, resolved.worktreeId)
        : false;
    },
    dispatchInFlight: (target) => chatState.isDispatchInFlight(target),
    // A completion watcher's notification can't reach an archived chat, so a
    // Slack tab that promised a result stays open until it arrives.
    awaitsWatcher: async (target) => {
      const { getAppAdvisorWatcherService } =
        await import('../app-advisor/watchers');
      const watchers = await getAppAdvisorWatcherService().list(
        target,
        'autoArchive',
      );
      return watchers.some(
        (watcher) => watcher.status === 'active' || watcher.status === 'firing',
      );
    },
    dispatch: (request) =>
      runtime
        ? dispatchTrustedChatCommand(
            request,
            createChatCommandDispatchOptions(
              chatState,
              runtime.dispatcher,
              AUTO_ARCHIVE_CALLER,
            ),
          )
        : chatState.command(request),
    warn: (message, details) => {
      logMainProcessWarn(`[auto-archive] ${message}`, details);
    },
  });
}

export function registerChatHandlers(
  accessors: WindowAccessors,
  runtime?: DesktopCanopyRuntimeAccessors,
): void {
  chatCommandRuntime = runtime;
  installDesktopChatAutoArchiver(runtime);
  const getWindow = accessors.getMainWindow;
  chatSettingsWindow = getWindow;
  setCoreChatSettingsHost(createInstalledChatSettingsHost());
  setWorktreeChatWindowAccessor(getWindow);
  deferredToolsReloadCoordinator.subscribe((event) => {
    holdDispatchForDeferredReload(getChatQueueService(), event);
    if (isBotProjectId(event.scope.projectId)) {
      sendToWindow(
        accessors.getAppAdvisorWindow(),
        IPC_CHANNELS.chatDeferredToolsReloadEvent,
        event,
      );
    }
    sendToWindow(getWindow(), IPC_CHANNELS.chatDeferredToolsReloadEvent, event);
  });

  setSendModelPreparer((req, remote) =>
    prepareSendModel(req, getWindow, remote),
  );
  // CAN-9908: under the daemon chat route, main's host-initiated sends
  // (usage-limit resumes, watcher deliveries, managed delegation messages) go
  // to core-daemon, each as its own feature caller, and never run in main.
  // Today the daemon send refuses every one of them typed: it takes their
  // automation facts only from a trusted host send (#15254), not named here.
  setDaemonHostChatSend(
    createDaemonHostChatSend({
      hasRuntime: () => chatCommandRuntime !== undefined,
      send: (params, options) => {
        if (!chatCommandRuntime) throw canopyCapabilityUnavailableError();
        return chatCommandRuntime.dispatcher.instruction(
          'core.chat.message.send',
          params,
          options,
        );
      },
      findWorkerRoot,
      resolveCwd: resolveWorktreeCwd,
      approvalRevision: chatTurnApprovalRevision,
    }),
  );
  setAutoModelRoutingDispatcher(
    async (req, origin, fromQueue, held): Promise<ChatSendMessageRequest> => {
      await assertCoworkChatRootPresent(req.projectId, req.worktreeId);
      if (
        req.modelSelectionMode === 'auto' &&
        req.asyncQuestionId === undefined &&
        req.assistantMode !== 'app-advisor' &&
        !isBotProjectId(req.projectId) &&
        req.projectId !== PIPELINE_EDITOR_PROJECT_ID &&
        req.projectId !== PLAN_EXPLORE_CHAT_PROJECT_ID &&
        req.projectId !== CODE_REVIEW_CHAT_PROJECT_ID
      ) {
        validateId(req.projectId, 'projectId');
        validateId(req.worktreeId, 'worktreeId');
        validateId(req.chatId, 'chatId');
        validateId(req.userMessageId, 'userMessageId');
        const tab = await readCanonicalChatTab(
          req.projectId,
          req.worktreeId,
          req.chatId,
          true,
        );
        if (
          (req.modelConfig?.thinkingLevel ??
            req.thinkingLevel ??
            tab?.modelConfig?.thinkingLevel ??
            tab?.thinkingLevel) === 'persistent'
        ) {
          throw new Error('Choose a specific Codex model to use Persistent.');
        }
        const preferences = await readPreferencesFile().catch(() => null);
        // A known Ultra fast request still rejects when preferences or tab
        // state cannot be read. Auto cannot honor it or commit its prompt.
        assertAutoRoutingCodexSpeed(
          resolveAutoRoutingCodexSpeed({
            requestModelConfig: req.modelConfig,
            requestCodexFastModeEnabled: req.codexFastModeEnabled,
            tab,
            defaults: preferences?.providerModelConfigDefaults,
          }),
        );
        let routed = false;
        if (tab && preferences) {
          const routing = beginChatAutoRouting(req);
          const controller = routing.controller;
          // A Stop before routing began still ends it (CAN-9216).
          if (held.isStopped?.()) controller.abort();
          try {
            controller.signal.throwIfAborted();
            // Bind the session's work owner now, as the turn dispatch will
            // (idempotent: the first capture for a session wins, so a
            // background-created session keeps its run's context), and send
            // it with the resolve call so the server verifies it (CAN-3462).
            const workOwnerSession = {
              projectId: req.projectId,
              worktreeId: req.worktreeId,
              chatId: req.chatId,
              // The same context the turn dispatch binds, so the resolve
              // call and the proxy claim the same owner.
              ...(tab.executionContext === undefined
                ? {}
                : { executionContext: tab.executionContext }),
            };
            captureSessionWorkOwner(workOwnerSession);
            const workOwner = await resolveSessionWorkOwner(workOwnerSession);
            controller.signal.throwIfAborted();
            const resolution = await routeDesktopAutoTurn({
              // Stale session routing must not pick the AI Credits lane.
              request: withEffectiveAiCreditsRouting(req),
              tab,
              preferences,
              standalone:
                req.projectId === STANDALONE_CHAT_PROJECT_ID ||
                isCoworkWorkspace(req.projectId),
              workspace:
                getWorkspaceType(req.projectId) ??
                (isCoworkWorkspace(req.projectId) ? 'cowork' : 'single-repo'),
              signal: controller.signal,
              ...(workOwner ? { workOwner } : {}),
            });
            controller.signal.throwIfAborted();
            if (resolution) {
              const preserveModelSelectionMode = !resolution.durableLoss;
              // Unset while the assignments are unread: the chat stays
              // unpinned and takes the saved assignment after the read.
              const routedHarness =
                !tab.executionHarness &&
                getChatHarnessOptions(resolution.modelId).includes(
                  resolution.harness,
                )
                  ? resolveFreshPinHarness(resolution.modelId, {
                      intent: 'auto-route',
                      resolved: resolution.harness,
                    })
                  : undefined;
              try {
                const changed = await changeChatModel(
                  {
                    projectId: req.projectId,
                    worktreeId: req.worktreeId,
                    chatId: req.chatId,
                    model: resolution.modelId,
                    ...(routedHarness
                      ? { executionHarness: routedHarness }
                      : {}),
                  },
                  getWindow,
                  {
                    preserveModelSelectionMode,
                    autoRoutedMessageId: req.userMessageId,
                    canCommit: held.canCommit,
                  },
                );
                controller.signal.throwIfAborted();
                if (!changed) throw new AutoModelRoutingApplyError();
              } catch (error) {
                controller.signal.throwIfAborted();
                // A pairing refusal stays typed: the queue restores the row.
                assertChatPairingAuthorized(held.canCommit);
                if (isAutoModelRoutingApplyError(error)) throw error;
                throw new AutoModelRoutingApplyError(error);
              }
              if (resolution.attribution.outcome === 'fallback') {
                const modelLabel = getModelDisplayName(resolution.modelId);
                if (origin === 'desktop' && !fromQueue) {
                  autoRoutingNotices.set(
                    autoRoutingTurnKey(req),
                    resolution.durableLoss
                      ? `Model routing is unavailable for this account, so this chat is now using ${modelLabel}.`
                      : `Model routing couldn’t choose a model, so this message used ${modelLabel}.`,
                  );
                }
              }
              const canonical = await readCanonicalChatTab(
                req.projectId,
                req.worktreeId,
                req.chatId,
              );
              req = {
                ...req,
                model: resolution.modelId,
                providerType:
                  canonical?.providerType ??
                  requireProviderForModel(resolution.modelId),
                executionHarness:
                  canonical?.executionHarness ?? resolution.harness,
                ...(canonical?.modelConfig
                  ? { modelConfig: canonical.modelConfig }
                  : {}),
                ...(preserveModelSelectionMode
                  ? { modelSelectionMode: 'auto' as const }
                  : { modelSelectionMode: undefined }),
                modelRouting: resolution.attribution,
              };
              routed = true;
            }
          } finally {
            routing.dispose();
          }
        }
        // Routing read the echo (an OpenCode one changes its lane); a turn it
        // didn't route drops it, as a pinned send does (CAN-10446).
        if (!routed) req = withoutUnpinnedHarnessEcho(req, tab);
      }
      return req;
    },
  );

  const dispatchChatMessageNowBody = async (
    event: IpcMainInvokeEvent | undefined,
    req: ChatSendMessageRequest,
    authorization: AuthorizedChatDispatch | undefined,
    allowMainOwnedAgentInput: boolean,
    explicitCanCommit?: ChatPairingCheck,
    remoteSend?: boolean,
    onTurnAccepted?: () => void,
    prompt?: ComposerPrompt,
    keptBotModeOrigins?: BotModeOrigins,
  ): Promise<ChatSendMessageResult> => {
    const canCommit = captureRemotePairingGuard(
      event,
      explicitCanCommit ?? authorization?.canDispatch,
    );
    if (!allowMainOwnedAgentInput) assertUntrustedChatInput(req);
    // CAN-10162 C1c: added once the request passed the untrusted-input check.
    if (keptBotModeOrigins !== undefined)
      req = { ...req, botModeOrigins: keptBotModeOrigins };
    // Another computer's send (CAN-8335): marked once it passed the untrusted
    // input check, it rides the queued request and the committed message. A
    // queued row dispatches main-owned and keeps the mark it was saved with.
    if (
      event !== undefined &&
      resolveRemoteBridgeSender(event.sender) !== null
    ) {
      // Named from this computer's pairing record only (CAN-7947).
      req = {
        ...req,
        remoteInput: true,
        ...(remoteBridgeHasLegacyEffort(event.sender)
          ? { legacyCodexEffort: true }
          : {}),
        ...remoteSenderLabelOption(event.sender),
      };
    }
    const {
      projectId,
      worktreeId,
      chatId,
      userMessageId,
      text,
      fileReferences,
      attachmentPaths,
      attachmentPromptContexts,
      inputMode,
      planMode,
      approvalMode: requestedApprovalMode,
      sessionApprovalRules,
      modelConfig,
      thinkingLevel,
      model,
      sdkSessionId,
      codexReconstructionSeedId,
      claudeForkSession,
      claudeForkResumeAt,
      claudeForkStartsFresh,
      pluginSelections,
      packageOverlay,
      deferredToolsAllowed,
      providerType,
      executionHarness,
      codexProposalMode,
      codexFastModeEnabled,
      selectedRepoId,
      assistantMode,
      hiddenContext,
      initiationSource,
      pendingSystemInstructions,
      aiCreditsRouting,
      subscriptionBillingOverride,
      // Stale session routing is ignored, not rewritten here (CAN-4200).
    } = withEffectiveAiCreditsRouting(req);
    // Set only by main for an admitted agent send; it can only narrow.
    const admittedApproval = allowMainOwnedAgentInput
      ? req.admittedApproval
      : undefined;
    const isPipelineEditorTarget = isPipelineEditorTurnTarget(
      projectId,
      worktreeId,
    );
    // Activation signal (CAN-2438): the user submitted a real task.
    // Deliberately excludes the app-managed assistant surfaces -- a single
    // App Advisor or Pipeline Editor question is not "started working", and
    // latching on it would permanently suppress the campaign whose whole
    // premise is that the user has not begun. Latching is idempotent and
    // never rejects, so it cannot affect the send path.
    if (!isBotProjectId(projectId) && !isPipelineEditorTarget) {
      void latchFirstTaskSubmitted(new Date().toISOString());
      // Onboarding checklist "Start a chat" (CAN-2663) shares this signal
      // and its exclusions for the same reason: an App Advisor or Pipeline
      // Editor question is a Canopy-owned assistant turn, not the user
      // starting a chat of their own.
      //
      // This latches EARLY, before the validation below, matching
      // `latchFirstTaskSubmitted`'s long-standing placement. The other send
      // funnel (`services/chat-service.ts::sendWorktreeChatMessage`)
      // deliberately latches late, after its org-policy gate. The two are
      // knowingly asymmetric — do not "fix" one into matching the other
      // without moving both, since this one's placement is shared with the
      // CAN-2438 activation signal.
    }
    if (isBotProjectId(projectId)) {
      await assertBackgroundServiceReachable();
      const approvalMode = clampToLiveApprovalMode(
        projectId,
        worktreeId,
        chatId,
        requestedApprovalMode,
      );
      requestAppAdvisorPresentation(
        accessors,
        req.hiddenContext?.kind === 'canopy-watcher-event'
          ? 'watcher_turn'
          : 'user_send',
      );
      const disposition = await dispatchAppAdvisorChatMessage(
        { ...req, approvalMode },
        {
          getMainWindow: accessors.getMainWindow,
          getAppAdvisorWindow: accessors.getAppAdvisorWindow,
          toolSurfaces: {
            getMainWindow: accessors.getMainWindow,
            getAppAdvisorWindow: accessors.getAppAdvisorWindow,
            openAppAdvisorWindow: accessors.openAppAdvisorWindow,
            ensureAppAdvisorWindow: accessors.ensureAppAdvisorWindow,
          },
          ...(authorization ? { authorization } : {}),
          ...(canCommit ? { canCommit } : {}),
          ...(onTurnAccepted ? { onTurnAccepted } : {}),
        },
      );
      return { disposition };
    }
    const hasPartialPipelineEditorTarget =
      projectId === PIPELINE_EDITOR_PROJECT_ID ||
      worktreeId === PIPELINE_EDITOR_WORKTREE_ID;
    if (hasPartialPipelineEditorTarget) {
      if (!isPipelineEditorTarget) {
        throw new Error(
          'Invalid pipeline-editor chat target: use the pipeline-editor project with its legacy scope or a workflow assistant scope.',
        );
      }
      // Phase 01g3: nothing new runs in the read-only legacy scope, a queued
      // message from before the cutover included.
      assertNotLegacyPipelineEditorScope(projectId, worktreeId);
      if (canCommit !== undefined) throw remotePipelineEditorSendRefusal();
      await assertBackgroundServiceReachable();
      cancelTransientRetryForChat(
        { projectId, worktreeId, chatId },
        'manual-send',
      );
      const approvalMode = clampToLiveApprovalMode(
        projectId,
        worktreeId,
        chatId,
        requestedApprovalMode,
      );
      consumeDispatchAuthorization(authorization, {
        projectId,
        worktreeId,
        chatId,
        userMessageId,
      });
      await dispatchPipelineEditorChatMessage(
        { ...req, approvalMode },
        {
          getMainWindow: accessors.getMainWindow,
          toolSurfaces: {
            getMainWindow: accessors.getMainWindow,
          },
          ...(onTurnAccepted ? { onTurnAccepted } : {}),
        },
      );
      return {};
    }
    if (assistantMode === 'app-advisor' || isBotProjectId(projectId)) {
      throw new Error('Invalid App Advisor chat target.');
    }
    validateId(projectId, 'projectId');
    validateId(worktreeId, 'worktreeId');
    validateId(chatId, 'chatId');
    validateId(userMessageId, 'userMessageId');
    validateOptionalRepoId(selectedRepoId, 'selectedRepoId');
    cancelTransientRetryForChat(
      { projectId, worktreeId, chatId },
      'manual-send',
    );
    // Split PR lockdown: refuse chat sends that resolve to the locked
    // worktree. Advisor/pipeline-editor sentinel sends returned above and
    // are unaffected; a genuine worktree-targeted send whose worktree is
    // mid-split is refused with the typed lock error.
    assertNotSplitLocked(projectId, worktreeId, 'sending a chat message');
    await assertCoworkChatRootPresent(projectId, worktreeId);
    // Before memory preparation and the prompt commit: a Stop or newer
    // dispatch since admission makes this attempt stale. Only the inline
    // Cowork path dispatches here; a worktree send is admitted downstream
    // by the queue, whose final dispatcher consumes its capability.
    if (isCoworkWorkspace(projectId))
      consumeDispatchAuthorization(authorization, {
        projectId,
        worktreeId,
        chatId,
        userMessageId,
      });
    const cwd = resolveWorktreeCwd(projectId, worktreeId, selectedRepoId);
    const isStandalone = projectId === STANDALONE_CHAT_PROJECT_ID;
    const isCoworkChat = isCoworkWorkspace(projectId);
    // Conceptual chat-project id for cowork history/meta persistence. The
    // legacy sentinel keying carried it in `worktreeId`; the rekeyed
    // renderer sends the real cowork workspace id directly in `projectId`
    // (with `worktreeId` fixed to the cowork home worktree slot), so for a
    // real cowork id the conceptual id is `projectId` itself. Unused
    // outside the `isCoworkChat` branch below.
    const standaloneProjectId = isStandalone ? worktreeId : projectId;
    const requestedProviderType =
      providerType ?? (model ? requireProviderForModel(model) : 'claude');
    const effectiveModelSource = model ? getModelSource(model) : undefined;
    const persistedCoworkDispatch = isCoworkChat
      ? await readPersistedChatDispatchMetadata(
          projectId,
          worktreeId,
          chatId,
        ).catch(
          (): PersistedChatDispatchMetadata =>
            ({}) satisfies PersistedChatDispatchMetadata,
        )
      : ({} satisfies PersistedChatDispatchMetadata);
    const activeCoworkSession = isCoworkChat
      ? findMatchingSessionInfo(projectId, worktreeId, chatId)
      : undefined;
    const effectiveExecutionHarness =
      activeCoworkSession?.executionHarness ??
      persistedCoworkDispatch.executionHarness ??
      (persistedCoworkDispatch.model
        ? resolveFreshPinHarness(persistedCoworkDispatch.model, {
            intent: 'turn-routing',
          })
        : undefined) ??
      (model
        ? resolveFreshPinHarness(model, { intent: 'turn-routing' })
        : undefined) ??
      // Cursor is both the provider and the harness, so a tab persisted with
      // the Cursor provider and no model still routes to Cursor (and its
      // runtime preflight) rather than silently falling back to Claude.
      (persistedCoworkDispatch.providerType === 'opencode'
        ? 'opencode'
        : persistedCoworkDispatch.providerType === 'copilot'
          ? 'copilot'
          : persistedCoworkDispatch.providerType === 'cursor'
            ? 'cursor'
            : undefined) ??
      (requestedProviderType === 'ollama' ? 'claude' : requestedProviderType);
    // Cursor is both the provider and the harness: a turn routed to Cursor
    // records and runs the Cursor provider whatever label the request or the
    // persisted tab carried, so the session never sees a `claude` provider
    // paired with the Cursor harness.
    const effectiveProviderType: AgentProviderType =
      effectiveExecutionHarness === 'opencode'
        ? 'opencode'
        : effectiveExecutionHarness === 'copilot'
          ? 'copilot'
          : effectiveExecutionHarness === 'cursor'
            ? 'cursor'
            : requestedProviderType;
    // Reuse one live account-model snapshot for preflight, session options,
    // and audit records when the request omits its model.
    const liveAccountModel =
      (effectiveExecutionHarness === 'cursor' ||
        effectiveExecutionHarness === 'copilot' ||
        effectiveExecutionHarness === 'opencode') &&
      !model
        ? getSessionSelectedModel(projectId, worktreeId, chatId)
        : undefined;
    if (effectiveExecutionHarness === 'opencode') {
      if (!(await isOpenCodeRuntimeAvailable()))
        throw new Error('Connect OpenCode in Settings before sending.');
      await assertOpenCodeSelectionAvailable({
        model: model ?? liveAccountModel,
        session: { projectId, worktreeId, chatId },
      });
    }
    if (
      effectiveExecutionHarness === 'cursor' &&
      projectId === CODE_REVIEW_CHAT_PROJECT_ID
    ) {
      const { readCursorAccount } = await import('../cursor/connection');
      if (
        !(await isCursorRuntimeAvailable()) ||
        !(await readCursorAccount(AbortSignal.timeout(20_000)))
      )
        throw new Error(
          'Connect Cursor in Settings to send with Cursor, or choose another model.',
        );
    }

    if (effectiveExecutionHarness === 'copilot') {
      if (!(await isCopilotRuntimeAvailable()))
        throw new Error('Connect Copilot in Settings to send with Copilot.');
      if (!model && !liveAccountModel)
        throw new Error('Choose a GitHub Copilot model before sending.');
      await assertCopilotModelAvailable(model ?? liveAccountModel);
    }
    if (
      isCoworkChat &&
      effectiveExecutionHarness === 'cursor' &&
      !(await isCursorRuntimeAvailable())
    ) {
      // Same preflight App Advisor applies: refuse before the prompt is
      // persisted so a disconnected runtime never leaves a dead message.
      throw new Error(
        'Connect Cursor in Settings to send with Cursor, or choose another model.',
      );
    }
    if (
      isCoworkChat &&
      effectiveExecutionHarness === 'cursor' &&
      !model &&
      !liveAccountModel
    ) {
      // A Cursor route with no model to run would only fail inside the
      // session, after the prompt was persisted; refuse it here so nothing is
      // written.
      throw new Error(
        'Choose a Cursor model to send with Cursor, or choose another model.',
      );
    }
    if (
      isCoworkChat &&
      executionHarness !== undefined &&
      executionHarness !== effectiveExecutionHarness
    ) {
      throw new Error(
        `Chat execution harness "${executionHarness}" does not match host-owned routing "${effectiveExecutionHarness}"`,
      );
    }
    if (
      effectiveProviderType === 'claude' &&
      (effectiveModelSource === undefined ||
        effectiveModelSource === 'claude-managed') &&
      !isCoworkChat
    ) {
      const terminalService = getClaudeTerminalSessionService();
      const terminalState = terminalService.getState(
        projectId,
        worktreeId,
        chatId,
      );
      const terminalTurnState = terminalState?.turnState;
      if (
        terminalTurnState === 'starting' ||
        terminalTurnState === 'running' ||
        terminalTurnState === 'cleaning_up'
      ) {
        throw new Error(
          `Claude Code terminal mode is currently active. Wait for it to finish before sending from ${BRAND.displayName}.`,
        );
      }
      if (
        terminalTurnState === 'idle' ||
        terminalTurnState === 'exited' ||
        terminalTurnState === 'error'
      ) {
        await terminalService.cleanup({
          projectId,
          worktreeId,
          chatId,
          reason: 'switch-to-native-send',
        });
      }
    }

    // Cowork turns need preferences before the system prompt is built so
    // the local-memory nudge is preference-gated exactly like the worktree
    // dispatch funnel; non-cowork sends keep skipping the read here.
    const preferences = isCoworkChat
      ? await readPreferencesFile().catch(() => null)
      : null;
    const coworkMemoryPolicy = isCoworkChat
      ? await resolveLocalMemoryPolicy({ projectId, worktreeId })
      : null;
    const systemPromptBody = isCoworkChat
      ? buildCoworkDispatchSystemPromptAppend(
          effectiveExecutionHarness,
          preferences?.localMemoryEnabled === true,
          coworkMemoryPolicy?.kind === 'scoped' &&
            coworkMemoryPolicy.privateMemory,
          chatVisualsPromptEligible(effectiveProviderType, 'cowork'),
        )
      : buildWorktreeInjectedToolPrompt(
          effectiveExecutionHarness,
          true,
          true,
          chatVisualsPromptEligible(effectiveProviderType, 'worktree'),
        );
    const systemPromptAppend = `${systemPromptBody}\n\n${chatAddressPrompt(
      agentChatAddress(projectId, worktreeId, chatId),
    )}`;

    if (isCoworkChat) {
      // An enforced organization gateway is judged before anything is
      // durable, so the composer keeps the draft (CAN-6701). The tab's
      // persisted model counts: a send with no explicit model still runs on
      // it. The session gate re-checks after saving.
      await assertTurnModelGatewayRoute(
        model ?? persistedCoworkDispatch.model,
        effectiveProviderType,
        () =>
          resolveAiCreditsScopeOwner({
            kind: 'work',
            projectId,
            worktreeId,
            chatId,
          }),
        'before-save',
        { deferToPolicy: true },
      );
      await assertBackgroundServiceReachable();
      // Start owner-scoped memory retrieval before the resource guard, as the
      // worktree dispatch path does, so the fetch overlaps turn setup.
      const memoryStartedAt = Date.now();
      const memoryPromise = prepareOrgMemory({
        userText: text,
        projectId: standaloneProjectId,
        worktreeId,
        chatId,
        userMessageId,
        ...(hiddenContext?.kind === undefined
          ? {}
          : { hiddenContextKind: hiddenContext.kind }),
        initiationSource: isUsageInitiationSource(initiationSource)
          ? initiationSource
          : 'user',
      });
      const memoryDeliveryTracker = createOrgMemoryDeliveryTracker({
        resultPromise: memoryPromise.then(
          (prepared) => prepared?.attempt.result ?? null,
        ),
        dispatchStartedAt: memoryStartedAt,
        clientChatId: clampId(chatId, MAX_TELEMETRY_CLIENT_ID_LENGTH),
      });
      let resourceGuard: ResourceGuardReservation | undefined;
      let coworkTurnRun: ChatTurnRunHandle | undefined;
      // Settles once per send: true when an attempt makes the acceptance
      // durable, false when the turn ends, the session is disposed or the
      // dispatch fails first. Only true releases the renderer event.
      let settleCoworkAcceptance: (durable: boolean) => void = () => undefined;
      const coworkAcceptanceSettled = new Promise<boolean>((resolve) => {
        settleCoworkAcceptance = resolve;
      });
      try {
        resourceGuard =
          await getResourceMonitorService().reserveChatTurnStart();
        const chatStateService = getChatStateService();
        const beforeCommit = authorization?.beforeCommit;
        await chatStateService.ensureChatForTrustedSend(
          req,
          canCommit,
          undefined,
          beforeCommit,
        );
        // A guarded send's prompt commits only with `:accepted`, in one
        // transaction; `commitCoworkAcceptanceOnce` is that write.
        let coworkTurnHandoffAccepted = false;
        let coworkSessionDisposedAtAcceptance = false;
        if (canCommit) {
          const accepted = await chatStateService.hasMutation(
            { projectId, worktreeId },
            `${chatId}:${userMessageId}:accepted`,
          );
          if (accepted) {
            await chatStateService.repairAcceptedUserPrompt(
              req,
              buildTrustedUserPromptEvent(req),
              canCommit,
            );
            await clearUsageLimitedChat({ projectId, worktreeId, chatId });
            return { disposition: 'already_accepted' };
          }
        } else {
          const verifyPrompt = persistentPromptProof(req);
          const promptCommitted = await chatStateService.ingestProviderEvent({
            projectId,
            worktreeId,
            chatId,
            data: buildTrustedUserPromptEvent(req),
            beforePublish:
              verifyPrompt || beforeCommit
                ? (): void => {
                    beforeCommit?.();
                    verifyPrompt?.();
                  }
                : undefined,
            mutationId: `${chatId}:${userMessageId}:user-prompt`,
            providerType: effectiveProviderType,
            turnUserMessageId: userMessageId,
          });
          if (!promptCommitted) {
            const accepted = await chatStateService.hasMutation(
              { projectId, worktreeId },
              `${chatId}:${userMessageId}:accepted`,
            );
            if (accepted) {
              await clearUsageLimitedChat({ projectId, worktreeId, chatId });
              return { disposition: 'already_accepted' };
            }
          }
        }
        const messageText = buildSubmittedMessageText({
          text,
          fileReferences,
          attachmentPaths,
          attachmentPromptContexts,
          // `cwd` already resolves to the cowork home dir for both the
          // legacy sentinel keying and real cowork workspace ids.
          attachmentBaseDir: getCoworkManagedSubdir(cwd, 'attachments'),
          cwd,
          inputMode,
          pendingSystemInstructions,
        });
        // Same preference-gated local-memory preparation as the worktree
        // dispatch funnel. `standaloneProjectId` is the real cowork
        // workspace id for both keyings, so `resolveMemoryWorkspaceId`
        // passes it through unchanged and injection reads the same
        // directory SaveMemory/SearchMemory use. Organization memory uses
        // the shared preparation policy and the workspace's persisted owner.
        const localMemory = await prepareLocalMemoryContext({
          userText: text,
          projectId: standaloneProjectId,
          worktreeId,
        });
        const runtimeOwner = await standaloneChatOwner(model, {
          projectId,
          worktreeId,
          chatId,
        });
        const runtime = model
          ? await resolveAgentModelRuntime({
              projectId: standaloneProjectId,
              model,
              ...(runtimeOwner && { owner: runtimeOwner }),
              systemPromptAppend,
              pluginSelections,
              providerType: effectiveProviderType,
              executionHarness: effectiveExecutionHarness,
            })
          : undefined;
        const runtimeProviderType =
          runtime?.providerType ?? effectiveProviderType;
        const coworkAcceptedData = {
          type: CANOPY_USER_PROMPT_ACCEPTED_EVENT_TYPE,
          canopy_turn_user_message_id: userMessageId,
          ...(pendingSystemInstructions?.length
            ? {
                canopy_consumed_pending_system_instruction_ids:
                  pendingSystemInstructions.map(
                    (instruction) => instruction.id,
                  ),
              }
            : {}),
        };
        const commitCoworkAcceptanceOnce = retryableAcceptance(async () => {
          if (canCommit)
            await chatStateService.commitAutomationStartBanner(req);
          const result = await chatStateService.ingestProviderEventWithResult({
            projectId,
            worktreeId,
            chatId,
            data: {
              ...coworkAcceptedData,
              ...(canCommit
                ? {
                    [CANOPY_ACCEPTED_STAGED_PROMPT_FIELD]:
                      buildTrustedUserPromptEvent(req),
                  }
                : {}),
              // A prompt sent into a disposed session never runs, so
              // the chat's start stays pending for the next send.
              ...(req.startsNewTrackedChat
                ? {
                    [CANOPY_ACCEPTED_CLAIMS_CHAT_START_FIELD]:
                      coworkSessionDisposedAtAcceptance ? 'defer' : true,
                  }
                : {}),
            },
            mutationId: `${chatId}:${userMessageId}:accepted`,
            providerType: runtimeProviderType,
            turnUserMessageId: userMessageId,
          });
          if (result.outcome === 'applied' && result.newChatStartedAt)
            await notifyCanonicalChatStarted(
              { projectId, worktreeId, chatId },
              userMessageId,
              result.newChatStartedAt,
            ).catch(() => undefined);
          settleCoworkAcceptance(true);
        });
        // The live account session's model (a model-less Cowork send) is the
        // model the turn runs on, so it is what the audit trail, chat events,
        // and session options record.
        const runtimeModel = runtime?.runtimeModel ?? model ?? liveAccountModel;
        // Global Instructions (Instructions settings) — "User Overall
        // Preferences" block resolved for this cowork session context and
        // appended after the cowork/Agent system prompt. Reaches the
        // provider only when a session is (re)created.
        const chatGlobalInstructions = preferences?.globalInstructions?.chats;
        const currentGlobalInstructionsBlock = chatGlobalInstructions
          ? buildUserOverallPreferencesBlock(chatGlobalInstructions, {
              harness: runtimeProviderType,
              model: resolveModelAlias(runtimeModel ?? ''),
              workspaceType: 'cowork',
            })
          : '';
        const globalInstructionsBlock = sdkSessionId
          ? (req.globalInstructionsSnapshot ??
            getSessionGlobalInstructionsSnapshot(
              projectId,
              worktreeId,
              chatId,
            ) ??
            '')
          : currentGlobalInstructionsBlock;
        const composedSystemPromptAppend =
          appendUserOverallPreferencesBlock(
            runtime?.systemPromptAppend ?? systemPromptAppend,
            globalInstructionsBlock,
          ) ?? systemPromptAppend;
        const observedSystemPromptAppend = composedSystemPromptAppend;
        const chatModelConfig = resolveProviderModelConfig(
          effectiveExecutionHarness,
          {
            thinkingLevel,
            modelConfig: buildModelConfigInput(modelConfig, {
              thinkingLevel,
              codexFastModeEnabled,
            }),
          },
          preferences?.providerModelConfigDefaults,
        );
        if (chatModelConfig.thinkingLevel === 'persistent') {
          if (req.legacyCodexEffort)
            throw new Error(LEGACY_PERSISTENT_EFFORT_REFUSAL);
          if (req.modelSelectionMode === 'auto' || !model)
            throw new Error('Choose a specific Codex model to use Persistent.');
        }
        // A quick turn (voice mode's lookups) caps this turn only: the
        // session is created with the chat's own settings.
        const effectiveModelConfig =
          req.quickTurn === true
            ? quickTurnModelConfig(chatModelConfig, effectiveExecutionHarness)
            : chatModelConfig;
        const applyTurnThinking = (
          session: Pick<AgentSession, 'setThinkingLevel'>,
        ): Promise<void> =>
          applyQuickTurnThinking(session, req.quickTurn === true, {
            turn: effectiveModelConfig.thinkingLevel,
            chat: chatModelConfig.thinkingLevel,
          });
        const codexPreferences =
          effectiveExecutionHarness === 'codex' ? preferences : null;
        // Claude and Cursor both rewrite shell commands through the
        // bundled RTK hook; Codex has no rewrite seam.
        const rtkEnabled =
          effectiveExecutionHarness === 'claude' ||
          effectiveExecutionHarness === 'copilot' ||
          effectiveExecutionHarness === 'opencode' ||
          effectiveExecutionHarness === 'cursor'
            ? preferences?.rtkEnabled !== false
            : false;

        // Canonical eligibility controls initial title generation, including
        // retries after failed persistence. Work entry metadata derives from
        // canonical tab state. A send the session will refuse with
        // `no_billing_source` (known from caches only) schedules no title
        // helper (CAN-7062); naming stays pending for a later turn.
        if (
          !isNoBillingSourceRefusalCached(
            {
              projectId,
              model: runtimeModel,
              aiCreditsRouting,
              subscriptionBillingOverride,
            },
            runtimeProviderType,
          )
        ) {
          scheduleChatSummary({
            projectId,
            worktreeId,
            chatId,
            cwd,
            getWindow,
            standaloneChatProjectId: standaloneProjectId,
            linkTarget: buildStandaloneChatLinkTarget(
              standaloneProjectId,
              chatId,
            ),
          });
        }

        await assertCoworkChatRootPresent(projectId, worktreeId);
        if (shouldRecreateSessionOnNextTurn(projectId, worktreeId, chatId)) {
          await destroySession(projectId, worktreeId, chatId, {
            retainDelegations: true,
          });
        }

        const sessionPluginSelections = await normalizeAccountMcpSelections(
          runtime?.pluginSelections ?? pluginSelections,
        );
        // Read before the approval below: a change from here to begin moves
        // it, and the turn then carries no launch (CAN-6995).
        const approvalRevision = chatTurnApprovalRevision({
          projectId,
          worktreeId,
          chatId,
        });
        // The saved chat's authority as the session is created; the request
        // can only narrow it (CAN-4469).
        const turnApprovalTarget = {
          projectId,
          worktreeId,
          chatId,
          userMessageId,
          approvalMode: requestedApprovalMode,
          sessionApprovalRules,
          admittedApproval,
        };
        const {
          approvalMode,
          sessionApprovalRules: turnSessionApprovalRules,
          chatApprovalMode,
        } = await resolveChatTurnApprovalAuthority(turnApprovalTarget);
        const sessionOptions = {
          cwd,
          ...(selectedRepoId ? { selectedRepoId } : {}),
          projectId,
          worktreeId,
          chatId,
          planMode,
          approvalMode,
          sessionApprovalRules: turnSessionApprovalRules,
          codexProposalMode,
          thinkingLevel: chatModelConfig.thinkingLevel,
          modelConfig: chatModelConfig,
          model: runtimeModel,
          selectedModel: model ?? liveAccountModel,
          sdkSessionId,
          codexReconstructionSeedId,
          ...(claudeForkSession ? { claudeForkSession: true } : {}),
          ...(claudeForkSession && claudeForkResumeAt
            ? { claudeForkResumeAt }
            : {}),
          ...(claudeForkStartsFresh ? { claudeForkStartsFresh: true } : {}),
          pluginSelections: sessionPluginSelections,
          // An automation's installed package (CAN-5379), as the worktree
          // dispatch and the native standalone send apply it.
          ...(packageOverlay ? { packageOverlay } : {}),
          // An automation's turn resolves accounts unattended (CAN-6232).
          ...turnAccountResolution(req),
          applyGlobalPluginDefaults:
            chatSurfaceUsesGlobalPluginDefaults(projectId),
          deferredToolsAllowed: deferredToolsAllowed !== false,
          systemPromptAppend: runtime?.systemPromptAppend ?? systemPromptAppend,
          globalInstructionsBlock,
          globalInstructionsSnapshot: sdkSessionId
            ? globalInstructionsBlock
            : undefined,
          providerType: runtimeProviderType,
          executionHarness: effectiveExecutionHarness,
          codexAppServerIdleTimeoutMinutes: codexPreferences
            ? agentProcessIdleTimeoutMinutes(codexPreferences)
            : undefined,
          codexMaxConcurrentSubagents:
            codexPreferences?.codexMaxConcurrentSubagents,
          codexMultiAgentEnabled:
            codexPreferences?.codexMultiAgentStandaloneChatsEnabled,
          rtkEnabled,
          ...(aiCreditsRouting ? { aiCreditsRouting } : {}),
          ...(subscriptionBillingOverride
            ? { subscriptionBillingOverride: true }
            : {}),
        };
        // Without an admitted agent send's cap, which binds only this turn's
        // session, so the chat's later turns run at its own mode.
        setLiveApprovalMode(projectId, worktreeId, chatId, chatApprovalMode);
        const watcherAcceptedAt = new Date().toISOString();
        const watcherContext = captureCanonicalChatProducerContext({
          projectId,
          worktreeId,
          chatId,
        });
        let executionUserMessageId = userMessageId;
        const rejectedTurnRoots = new Map<
          string,
          ChatQueueRevivalLease | undefined
        >();
        let codexRootThreadId = sdkSessionId;
        const deliverSessionEvent = (
          data: unknown,
          occurredAt: string,
        ): void => {
          getExecutionObservabilityIngest().observeChatEvent(
            projectId,
            worktreeId,
            chatId,
            data,
          );
          sendChatEvent(getWindow(), projectId, worktreeId, chatId, data, {
            providerType:
              runtimeProviderType ??
              (runtimeModel ? getProviderForModel(runtimeModel) : undefined),
            model: runtimeModel,
          });

          const eventData = isRecord(data) ? data : null;
          if (
            eventData &&
            isRootTerminalChatEventData(eventData, codexRootThreadId)
          ) {
            if (
              deferredToolsReloadCoordinator.hasActiveReload({
                projectId,
                worktreeId,
                chatId,
              })
            ) {
              return;
            }
            const status = getChatTurnAuditStatus(eventData);
            getChatQueueService().onTurnTerminal(
              { projectId, worktreeId, chatId },
              status === 'success'
                ? 'complete'
                : status === 'failure'
                  ? 'error'
                  : 'cancelled',
              executionUserMessageId,
            );
            const error =
              eventData.type === 'error'
                ? typeof eventData.error === 'string'
                  ? eventData.error
                  : 'Unknown error'
                : eventData.is_error === true &&
                    typeof eventData.result === 'string'
                  ? eventData.result
                  : undefined;
            getExecutionObservabilityIngest().completeChatTurn(
              projectId,
              worktreeId,
              chatId,
              status,
              error,
            );
            void notifyCanonicalChatTerminal(
              { projectId, worktreeId, chatId },
              executionUserMessageId,
              eventData,
              status,
              occurredAt,
              watcherContext,
              executionUserMessageId === userMessageId
                ? watcherAcceptedAt
                : undefined,
            ).catch(() => undefined);
            scheduleSummaryGeneration(projectId, worktreeId, getWindow);
          }
        };
        let sessionEventCommitTail = Promise.resolve();
        let sessionEventSequence = 0;
        const handleSessionEvent = (
          data: unknown,
          markPersistenceSettled?: () => void,
        ): Promise<void> => {
          codexRootThreadId = readCodexRootThreadId(data) ?? codexRootThreadId;
          const occurredAt = new Date().toISOString();
          const dataRecord = isRecord(data) ? data : null;
          const pickupUserMessageId =
            dataRecord?.type === 'canopy_input_delivery' &&
            dataRecord.phase === 'picked-up' &&
            dataRecord.startsTurn === true &&
            typeof dataRecord.userMessageId === 'string'
              ? dataRecord.userMessageId
              : undefined;
          // The router keeps its lease metadata outside event data, so inspect
          // the original routed object before any continuation can clone it.
          const turnRootAcceptance = getTurnRootAcceptance(data);
          const sequence = sessionEventSequence;
          sessionEventSequence += 1;
          sessionEventCommitTail = sessionEventCommitTail
            .then(async () => {
              const taggedRootId =
                dataRecord &&
                typeof dataRecord.canopy_turn_user_message_id === 'string'
                  ? dataRecord.canopy_turn_user_message_id
                  : undefined;
              const isIdleStatusEvent =
                dataRecord?.type === 'system' &&
                dataRecord.subtype === 'status' &&
                dataRecord.status === 'idle';
              // A delegate's snapshot keeps the tag of the turn that started
              // it. Like the router and the worktree route, deliver it under
              // any root, including a rejected one.
              const ownedDelegation = isOwnedDelegationEvent(data);

              if (
                pickupUserMessageId === undefined &&
                !ownedDelegation &&
                taggedRootId !== undefined &&
                rejectedTurnRoots.has(taggedRootId)
              ) {
                if (isIdleStatusEvent) {
                  // Lifecycle activity already has its own session-manager
                  // listeners. Wake phase-13a reconciliation without
                  // feeding a rejected root back through canonical ingest.
                  getChatQueueService().reconcileSessionActivity();
                } else if (
                  dataRecord &&
                  isRootTerminalChatEventData(dataRecord, codexRootThreadId)
                ) {
                  const rejectedLease = rejectedTurnRoots.get(taggedRootId);
                  if (rejectedLease) {
                    getChatQueueService().rollbackTurnRevival(
                      { projectId, worktreeId, chatId },
                      rejectedLease,
                    );
                  }
                }
                markPersistenceSettled?.();
                return;
              }

              // Router-accepted output can arrive after canonical pickup
              // rejection. Drop a different tagged root before canonical
              // ingest so it cannot revive state under the current root.
              if (
                pickupUserMessageId === undefined &&
                !ownedDelegation &&
                dataRecord &&
                typeof dataRecord.canopy_turn_user_message_id === 'string' &&
                dataRecord.canopy_turn_user_message_id !==
                  executionUserMessageId
              ) {
                markPersistenceSettled?.();
                return;
              }

              if (coworkTurnHandoffAccepted) {
                await commitCoworkAcceptanceOnce().catch((error: unknown) => {
                  logMainProcessWarn(
                    '[chat-ipc] Failed to commit cowork acceptance before provider event',
                    error,
                  );
                });
                // No later event retries the acceptance once the turn ends.
                if (
                  dataRecord &&
                  isRootTerminalChatEventData(dataRecord, codexRootThreadId)
                )
                  settleCoworkAcceptance(false);
              }

              const ingestResult =
                await chatStateService.ingestProviderEventWithResult({
                  projectId,
                  worktreeId,
                  chatId,
                  data,
                  mutationId: `${chatId}:${userMessageId}:provider:${sequence}`,
                  providerType: runtimeProviderType,
                  turnUserMessageId: executionUserMessageId,
                });
              markPersistenceSettled?.();
              if (pickupUserMessageId !== undefined && dataRecord) {
                const queue = getChatQueueService();
                const target = { projectId, worktreeId, chatId };

                // Router refusal is definitive: it must never surface a
                // pickup that the route itself declined to adopt.
                if (turnRootAcceptance?.accepted === false) return;

                if (ingestResult.pickup === 'rejected') {
                  // Stop may leave a same-root dispatch running while the
                  // canonical ledger rejects an ambiguous/unknown attempt.
                  // That verdict cannot release or switch the live root.
                  if (
                    pickupUserMessageId !== executionUserMessageId &&
                    turnRootAcceptance?.accepted === true
                  ) {
                    const lease = turnRootAcceptance.lease;
                    if (lease) queue.rollbackTurnRevival(target, lease);
                    if (!rejectedTurnRoots.has(pickupUserMessageId)) {
                      rejectedTurnRoots.set(pickupUserMessageId, lease);
                    }
                  }
                  return;
                }

                if (turnRootAcceptance?.accepted === true) {
                  const lease = turnRootAcceptance.lease;
                  const pickupAccepted =
                    ingestResult.pickup === 'accepted' ||
                    ingestResult.pickup === 'already-accepted';
                  if (!pickupAccepted) {
                    if (pickupUserMessageId !== executionUserMessageId) {
                      if (lease) queue.rollbackTurnRevival(target, lease);
                      if (!rejectedTurnRoots.has(pickupUserMessageId)) {
                        rejectedTurnRoots.set(pickupUserMessageId, lease);
                      }
                    }
                    return;
                  }
                  if (lease) {
                    if (!queue.confirmTurnRevival(target, lease)) {
                      queue.rollbackTurnRevival(target, lease);
                      if (pickupUserMessageId !== executionUserMessageId) {
                        if (!rejectedTurnRoots.has(pickupUserMessageId)) {
                          rejectedTurnRoots.set(pickupUserMessageId, lease);
                        }
                      }
                      return;
                    }
                    executionUserMessageId = pickupUserMessageId;
                    rejectedTurnRoots.delete(pickupUserMessageId);
                  }
                }
              }

              // Activity-only events carry no durable change but are live.
              if (ingestResult.outcome === 'not-applied') {
                // Codex emits turn.completed before its synthesized result.
                // The result can therefore be a canonical no-op even though
                // the renderer still needs that single cancellation-aware
                // presentation boundary for unread and auto-archive effects.
                if (
                  isRecord(data) &&
                  data.type === 'result' &&
                  data.canopy_session_continues !== true
                ) {
                  sendChatEvent(
                    getWindow(),
                    projectId,
                    worktreeId,
                    chatId,
                    data,
                    {
                      providerType:
                        runtimeProviderType ??
                        (runtimeModel
                          ? getProviderForModel(runtimeModel)
                          : undefined),
                      model: runtimeModel,
                    },
                  );
                }
                return;
              }
              deliverSessionEvent(data, occurredAt);
            })
            .catch((error: unknown) => {
              markPersistenceSettled?.();
              logMainProcessError(
                `Failed to durably commit cowork chat event for ${projectId}/${worktreeId}/${chatId}`,
                error,
              );
            });
          return sessionEventCommitTail;
        };
        const turnRun = await beginChatTurnRun({
          scope: { workspaceId: projectId, worktreeId, chatId },
          turnId: userMessageId,
          eventNamespace: 'initial',
          providerId: sessionOptions.providerType,
          model: sessionOptions.model ?? null,
          initiationSource: 'user',
          settleOn: 'root-terminal',
          codexRootThreadId,
          launch: {
            surface: 'cowork',
            options: sessionOptions,
            approvalRevision,
            // Attachments cross as canonical ids, not paths: not yet.
            prompt:
              (fileReferences?.length ?? 0) > 0 ||
              (attachmentPaths?.length ?? 0) > 0
                ? null
                : text,
          },
        });
        coworkTurnRun = turnRun;
        const acquireSession = (): Promise<AgentSession> =>
          turnRun.execute(() =>
            getOrCreateRoutedSession(
              sessionOptions,
              turnRun.observe(handleSessionEvent),
              windowAgentInterfacePort(getWindow),
              {
                turnUserMessageId: userMessageId,
                acceptTurnRoot: async (turnUserMessageId) => {
                  await sessionEventCommitTail;
                  return getChatQueueService().acceptTurnRevival(
                    { projectId, worktreeId, chatId },
                    turnUserMessageId,
                  );
                },
                drainEventsBeforeRemoval: () => sessionEventCommitTail,
              },
            ),
          );
        const sessionBeforeDispatch = getSession(projectId, worktreeId, chatId);
        let session = await acquireSession();
        // A quick turn also runs on a faster model when the session it
        // reused can switch in place (see the worktree dispatch).
        const quickModel =
          req.quickTurn === true
            ? await admittedQuickTurnModel({
                model: runtimeModel,
                harness: effectiveExecutionHarness,
                chat: { projectId, worktreeId, chatId },
                sessionReused: session === sessionBeforeDispatch,
                speed: effectiveModelConfig.speed,
                workOwner: () =>
                  resolveSessionWorkOwner({ projectId, worktreeId, chatId }),
              })
            : undefined;
        const turnQuickModel = (): ChatModel | undefined =>
          session === sessionBeforeDispatch ? quickModel : undefined;
        const authoritativeGlobalInstructionsSnapshot =
          getSessionGlobalInstructionsSnapshot(projectId, worktreeId, chatId) ??
          globalInstructionsBlock;
        if (
          req.globalInstructionsSnapshot !==
            authoritativeGlobalInstructionsSnapshot ||
          globalInstructionsSnapshotSaveFailed({
            projectId,
            worktreeId,
            chatId,
          })
        ) {
          const current = await commitGlobalInstructionsSnapshot(
            chatStateService,
            { projectId, worktreeId, chatId },
            {
              sdkSessionId,
              providerType: req.providerType,
            },
            authoritativeGlobalInstructionsSnapshot,
            () =>
              getSessionGlobalInstructionsSnapshot(
                projectId,
                worktreeId,
                chatId,
              ),
          );
          if (current)
            sendChatEvent(getWindow(), projectId, worktreeId, chatId, {
              type: GLOBAL_INSTRUCTIONS_SNAPSHOT_EVENT_TYPE,
              globalInstructionsSnapshot:
                authoritativeGlobalInstructionsSnapshot,
            });
        }

        deferredToolsReloadCoordinator.registerResumeHandler(
          { projectId, worktreeId, chatId },
          async (request) => {
            request.signal.throwIfAborted();
            // The continuation is admitted through the hold the reload took
            // at its interruption, once its predecessor's end commits, as the
            // worktree and App Advisor continuations are.
            const admission =
              await getChatQueueService().admitDirectDispatchWhenAllowed(
                { projectId, worktreeId, chatId },
                request.userMessageId,
                request.signal,
                request.requestId,
              );
            if (!admission)
              throw new Error('The reload could not continue this chat.');
            let resumedTurnRun: ChatTurnRunHandle | undefined;
            try {
              request.signal.throwIfAborted();
              const resumedOwner = await standaloneChatOwner(model, {
                projectId,
                worktreeId,
                chatId,
              });
              const resumedRuntime = model
                ? await resolveAgentModelRuntime({
                    projectId: standaloneProjectId,
                    model,
                    ...(resumedOwner && { owner: resumedOwner }),
                    systemPromptAppend,
                    pluginSelections:
                      request.pluginSelections ?? pluginSelections,
                    providerType: request.providerType ?? effectiveProviderType,
                    executionHarness: effectiveExecutionHarness,
                  })
                : undefined;
              const resumedProviderType =
                resumedRuntime?.providerType ??
                request.providerType ??
                runtimeProviderType;
              // The renderer normally captures the init event's session id,
              // but deferred loading can begin in the same turn that created
              // the Codex thread. Read the provider-owned id from the old
              // session as the authoritative fallback so destroying that
              // session never turns capability materialization into a fresh,
              // history-less start because of renderer event timing.
              const providerSessionId = session.getProviderSessionId?.();
              const resumedPluginSelections =
                await normalizeAccountMcpSelections(
                  resumedRuntime?.pluginSelections ??
                    request.pluginSelections ??
                    sessionPluginSelections,
                );
              const resumedAuthority = await resolveChatTurnApprovalAuthority(
                turnApprovalTarget,
                { checkAdmission: false },
              );
              setLiveApprovalMode(
                projectId,
                worktreeId,
                chatId,
                resumedAuthority.chatApprovalMode,
              );
              const continuationSession = claudeContinuationSession(
                sessionOptions,
                {
                  requestedSessionId: request.sdkSessionId,
                  providerSessionId,
                },
              );
              const turnRun = await beginChatTurnRun({
                scope: { workspaceId: projectId, worktreeId, chatId },
                turnId: request.userMessageId,
                eventNamespace: deferredReloadEventNamespace(request.requestId),
                providerId: resumedProviderType,
                model: resumedRuntime?.runtimeModel ?? runtimeModel ?? null,
                initiationSource: 'user',
                settleOn: 'root-terminal',
                codexRootThreadId: continuationSession.sdkSessionId,
              });
              resumedTurnRun = turnRun;
              const acquireResumedSession = (): Promise<AgentSession> =>
                turnRun.execute(() =>
                  getOrCreateRoutedSession(
                    {
                      ...sessionOptions,
                      approvalMode: resumedAuthority.approvalMode,
                      sessionApprovalRules:
                        resumedAuthority.sessionApprovalRules,
                      model: resumedRuntime?.runtimeModel ?? runtimeModel,
                      ...continuationSession,
                      pluginSelections: resumedPluginSelections,
                      systemPromptAppend:
                        resumedRuntime?.systemPromptAppend ??
                        runtime?.systemPromptAppend ??
                        systemPromptAppend,
                      providerType: resumedProviderType,
                      codexAppServerIdleTimeoutMinutes:
                        resumedProviderType === 'codex' && preferences
                          ? agentProcessIdleTimeoutMinutes(preferences)
                          : undefined,
                      codexMaxConcurrentSubagents:
                        resumedProviderType === 'codex'
                          ? preferences?.codexMaxConcurrentSubagents
                          : undefined,
                      codexMultiAgentEnabled:
                        resumedProviderType === 'codex'
                          ? preferences?.codexMultiAgentStandaloneChatsEnabled
                          : undefined,
                    },
                    turnRun.observe(handleSessionEvent),
                    windowAgentInterfacePort(getWindow),
                    {
                      turnUserMessageId: userMessageId,
                      acceptTurnRoot: async (turnUserMessageId) => {
                        await sessionEventCommitTail;
                        return getChatQueueService().acceptTurnRevival(
                          { projectId, worktreeId, chatId },
                          turnUserMessageId,
                        );
                      },
                      drainEventsBeforeRemoval: () => sessionEventCommitTail,
                    },
                  ),
                );
              let resumedSession = await acquireResumedSession();
              getExecutionObservabilityIngest().recordInjectedPromptForOpenChatTurn(
                projectId,
                worktreeId,
                chatId,
                {
                  kind: 'system_prompt_append',
                  provider: resumedProviderType,
                  applicationCondition: 'deferred_tools_reload_continuation',
                  text: request.continuationText,
                  deferredToolsReload: {
                    enabledResources: request.enabledResources,
                  },
                },
              );
              const applyResumedSettings = async (): Promise<void> => {
                if (typeof planMode === 'boolean') {
                  await resumedSession.setPlanMode(planMode);
                }
                if (
                  (resumedProviderType === 'claude' ||
                    resumedProviderType === 'cursor' ||
                    resumedProviderType === 'copilot' ||
                    resumedProviderType === 'opencode') &&
                  resumedSession.setRtkEnabled
                ) {
                  await resumedSession.setRtkEnabled(rtkEnabled);
                }
                if (codexProposalMode && resumedSession.setCodexProposalMode) {
                  await resumedSession.setCodexProposalMode(codexProposalMode);
                }
                const resumedCodexIdleTimeoutMinutes = preferences
                  ? agentProcessIdleTimeoutMinutes(preferences)
                  : undefined;
                if (
                  resumedProviderType === 'codex' &&
                  typeof resumedCodexIdleTimeoutMinutes === 'number' &&
                  resumedSession.setCodexAppServerIdleTimeoutMinutes
                ) {
                  await resumedSession.setCodexAppServerIdleTimeoutMinutes(
                    resumedCodexIdleTimeoutMinutes,
                  );
                }
                await applyAgentSessionCodexSpeed(
                  resumedSession,
                  effectiveModelConfig.speed,
                );
                await applyTurnThinking(resumedSession);
                const liveResumedAuthority =
                  await resolveChatTurnApprovalAuthority(turnApprovalTarget, {
                    checkAdmission: false,
                  });
                restrictSessionApprovalRules(
                  projectId,
                  worktreeId,
                  chatId,
                  liveResumedAuthority.sessionApprovalRules,
                );
                setLiveApprovalMode(
                  projectId,
                  worktreeId,
                  chatId,
                  liveResumedAuthority.chatApprovalMode,
                );
                await resumedSession.setApprovalMode(
                  liveResumedAuthority.approvalMode,
                );
              };
              await applyResumedSettings();
              // As the first send's (CAN-9961).
              while (turnRun.awaitsNewSession())
                await turnRun.prepareAgain(async () => {
                  resumedSession = await acquireResumedSession();
                  await applyResumedSettings();
                });
              turnRun.signal.throwIfAborted();
              consumeDispatchAuthorization(admission.authorization, {
                projectId,
                worktreeId,
                chatId,
                userMessageId: request.userMessageId,
              });
              reservePromptBindingSlot(
                { projectId, worktreeId, chatId },
                request.userMessageId,
              );
              turnRun.executeSync(() => {
                resumedSession.sendMessage(request.continuationText, {
                  ...(effectiveExecutionHarness === 'codex'
                    ? { codexThinkingLevel: effectiveModelConfig.thinkingLevel }
                    : {}),
                  userMessageId: request.userMessageId,
                });
                if (request.userMessageId === userMessageId) {
                  captureTypedSteerTurnModelConfig(
                    resumedSession,
                    request.userMessageId,
                    effectiveModelConfig,
                  );
                }
              });
              turnRun.accepted();
            } catch (error) {
              resumedTurnRun?.abandon(error);
              admission.release();
              throw error;
            }
            admission.handedOff();
            if (request.signal.aborted) {
              await destroySession(projectId, worktreeId, chatId, {
                retainDelegations: true,
              });
              request.signal.throwIfAborted();
            }
          },
        );

        const validatedInitiationSource = isUsageInitiationSource(
          initiationSource,
        )
          ? initiationSource
          : 'user';

        // Overlap owner-scoped retrieval with session setup, using the same
        // total preparation budget as other chat dispatch paths.
        const preparedMemory = await raceWithTimeout(
          memoryPromise,
          remainingMemoryBudgetMs(memoryStartedAt),
        );
        const memory = preparedMemory?.attempt.result ?? null;
        if (preparedMemory === null) memoryDeliveryTracker.noteRaceLoss();
        const migrationNotice = await prepareRootMigrationChatNotice({
          projectId,
          worktreeId,
          chatId,
          provider: runtimeProviderType,
          userText: text,
          createdAt: async () => {
            const tabs = await getChatStateService().getCompatibilityTabs({
              projectId,
              worktreeId,
            });
            return tabs.tabs.find((tab) => tab.id === chatId)?.createdAt;
          },
        });
        // The first turn on a provider this chat switched to starts a fresh
        // session and carries the conversation so far (CAN-6445).
        const providerSwitchSeed = await loadProviderSwitchSeed({
          pending: persistedCoworkDispatch.providerSwitchSeedPending === true,
          projectId,
          worktreeId,
          chatId,
          userMessageId,
          model: runtimeModel,
        });
        const submittedText = composeSubmittedText(
          messageText,
          joinHiddenBlocks(
            providerSwitchSeed?.text,
            migrationNotice?.text,
            hiddenContext?.text,
          ),
          joinHiddenBlocks(memory?.renderedBlock, localMemory?.renderedBlock),
        );
        const applySessionSettings = async (): Promise<void> => {
          if (typeof planMode === 'boolean') {
            await session.setPlanMode(planMode);
          }
          // Authority narrowed while the session was created, or held by a
          // reused session, still applies.
          const liveApprovalAuthority = await resolveChatTurnApprovalAuthority(
            turnApprovalTarget,
            { checkAdmission: false },
          );
          restrictSessionApprovalRules(
            projectId,
            worktreeId,
            chatId,
            liveApprovalAuthority.sessionApprovalRules,
          );
          await session.setApprovalMode(liveApprovalAuthority.approvalMode);
          if (
            (effectiveExecutionHarness === 'claude' ||
              effectiveExecutionHarness === 'cursor' ||
              effectiveExecutionHarness === 'copilot' ||
              effectiveExecutionHarness === 'opencode') &&
            session.setRtkEnabled
          ) {
            await session.setRtkEnabled(rtkEnabled);
          }
          if (codexProposalMode && session.setCodexProposalMode) {
            await session.setCodexProposalMode(codexProposalMode);
          }
          if (codexPreferences && session.setCodexAppServerIdleTimeoutMinutes) {
            await session.setCodexAppServerIdleTimeoutMinutes(
              agentProcessIdleTimeoutMinutes(codexPreferences),
            );
          }
          await applyAgentSessionCodexSpeed(
            session,
            effectiveModelConfig.speed,
          );
          await applyQuickTurnModel(session, {
            quick: turnQuickModel(),
            chat: runtimeModel,
          });
          await applyTurnThinking(session);
          await session.setContextWindow?.(effectiveModelConfig.contextWindow);
        };
        await applySessionSettings();

        await assertCoworkChatRootPresent(projectId, worktreeId);
        // The last awaits before the send: a policy or AI gateway change since
        // the session was acquired prepares it again (CAN-9961).
        while (turnRun.awaitsNewSession())
          await turnRun.prepareAgain(async () => {
            session = await acquireSession();
            await applySessionSettings();
          });
        const dispatchStartedAt = Date.now();
        try {
          assertChatPairingAuthorized(canCommit);
          beforeCommit?.();
          assertPersistentPromptDispatch(
            req,
            runtimeModel,
            effectiveExecutionHarness,
            effectiveModelConfig.thinkingLevel,
          );
          turnRun.signal.throwIfAborted();
          reservePromptBindingSlot(
            { projectId, worktreeId, chatId },
            userMessageId,
          );
          const auditQuickModel = turnQuickModel();
          getExecutionObservabilityIngest().startChatTurn({
            projectId,
            worktreeId,
            chatId,
            provider: runtimeProviderType,
            // The model this turn runs on: a quick turn's, or the chat's.
            model: auditQuickModel ?? runtimeModel,
            requestedModel: model ?? runtimeModel,
            modelSource: auditQuickModel
              ? getModelSource(auditQuickModel)
              : effectiveModelSource,
            executionHarness: effectiveExecutionHarness,
            serviceTier:
              effectiveExecutionHarness === 'codex'
                ? codexServiceTierForModelConfig(effectiveModelConfig)
                : undefined,
            aiCreditsRouted: isSessionAiCreditsRouted(
              projectId,
              worktreeId,
              chatId,
            ),
            accountProxyRouted: isSessionAccountProxyRouted(
              projectId,
              worktreeId,
              chatId,
            ),
            ...(req.modelRouting ? { modelRouting: req.modelRouting } : {}),
            sdkSessionId,
            originalUserText: text,
            submittedText,
            orgMemoryBlock: memory?.renderedBlock,
            fileReferences,
            planMode: planMode === true,
            systemPromptAppend: observedSystemPromptAppend,
            userMessageId,
            isStandalone: true,
            standaloneProjectId,
            initiationSource: validatedInitiationSource,
            // Renderer input never carries turnSource: the untrusted-input
            // check refuses it, so only main's own senders set it.
            turnSource: classifyTurnSource({
              ...req,
              initiationSource: validatedInitiationSource,
            }),
            // Matches the skill usage eligibility of this dispatch below.
            skillSuggestionEligible:
              (validatedInitiationSource === 'user' ||
                validatedInitiationSource === 'portal') &&
              !req.hiddenContext,
          });
          turnRun.executeSync(() => {
            session.sendMessage(submittedText, {
              ...(effectiveExecutionHarness === 'codex'
                ? { codexThinkingLevel: effectiveModelConfig.thinkingLevel }
                : {}),
              userInitiatedTurn: isDirectChatTurn(
                req,
                validatedInitiationSource,
              ),
              userMessageId,
              ...(effectiveExecutionHarness === 'antigravity' &&
              providerSwitchSeed
                ? {
                    onPromptCompleted: (): Promise<void> =>
                      providerSwitchSeed.delivered('antigravity'),
                  }
                : {}),
              ...((effectiveExecutionHarness === 'opencode' ||
                effectiveExecutionHarness === 'antigravity') &&
              !req.hiddenContext &&
              attachmentPaths &&
              attachmentPaths.length > 0
                ? {
                    attachments: {
                      baseDir: getCoworkManagedSubdir(cwd, 'attachments'),
                      paths: [...attachmentPaths],
                    },
                  }
                : {}),
              countsTowardSkillUsage:
                (validatedInitiationSource === 'user' ||
                  validatedInitiationSource === 'portal') &&
                !req.hiddenContext,
            });
            captureTypedSteerTurnModelConfig(
              session,
              userMessageId,
              effectiveModelConfig,
              // The instructions this dispatch used, which later sends carry.
              {
                ...req,
                globalInstructionsSnapshot:
                  authoritativeGlobalInstructionsSnapshot,
              },
            );
          });
          turnRun.accepted();
          coworkTurnHandoffAccepted = true;
          onTurnAccepted?.();
          coworkSessionDisposedAtAcceptance = session.isDisposed?.() === true;
          if (session.isDisposed?.() !== true) {
            await migrationNotice?.delivered();
            if (effectiveExecutionHarness !== 'antigravity')
              await providerSwitchSeed?.delivered();
          }
        } catch (error) {
          if (memory?.facts.length && memory.searchId) {
            memoryDeliveryTracker.ackDropped(
              memory.organizationExternalId,
              memory.searchId,
              'send_failed',
            );
          }
          throw error;
        }
        // Nothing was written if this fails; the next provider event retries
        // the whole acceptance before its own output. The provider has the
        // prompt, so the send stands either way (CAN-9964).
        await commitCoworkAcceptanceOnce().catch((error: unknown) => {
          logMainProcessWarn(
            '[chat-ipc] Failed to commit cowork acceptance after handoff',
            error,
          );
        });
        // A disposed session sends no event that would retry it.
        if (session.isDisposed?.() === true) settleCoworkAcceptance(false);
        if (memory?.facts.length) {
          const disposed = session.isDisposed?.() === true;
          if (memory.searchId) {
            if (disposed)
              memoryDeliveryTracker.ackDropped(
                memory.organizationExternalId,
                memory.searchId,
                'turn_aborted',
              );
            else
              memoryDeliveryTracker.ackDelivered(
                memory.organizationExternalId,
                memory.searchId,
              );
          }
          if (!disposed) {
            const disclosure: Parameters<
              typeof persistOrgMemoryUsedForChat
            >[0] = {
              projectId,
              worktreeId,
              chatId,
              userMessageId,
              organizationExternalId: memory.organizationExternalId,
              ...(memory.searchId ? { searchId: memory.searchId } : {}),
              facts: memory.facts,
            };
            await persistOrgMemoryUsedForChat(disclosure).catch(
              (error: unknown) => {
                // Keep the turn alive if durable disclosure persistence
                // fails; the live renderer still receives the event below.
                logMainProcessError(
                  '[org-memory] Failed to persist memory-used metadata',
                  error,
                );
              },
            );
            const memoryUsedEvent: OrgMemoryUsedEventData = {
              type: ORG_MEMORY_USED_EVENT_TYPE,
              localChatId: chatId,
              localMessageId: userMessageId,
              organizationExternalId: memory.organizationExternalId,
              ...(memory.searchId ? { searchId: memory.searchId } : {}),
              facts: memory.facts,
            };
            sendChatEvent(
              getWindow(),
              projectId,
              worktreeId,
              chatId,
              memoryUsedEvent,
            );
          }
        }
        // The renderer applies acceptance side effects at once, so it hears of
        // it only after the acceptance is durable, from whichever attempt.
        void coworkAcceptanceSettled.then((durable) => {
          if (!durable) return;
          sendToWindow(getWindow(), IPC_CHANNELS.chatEvent, {
            projectId,
            worktreeId,
            chatId,
            data: coworkAcceptedData,
          });
        });
        await clearUsageLimitedChat(
          { projectId, worktreeId, chatId },
          { onlyIfDetectedBefore: dispatchStartedAt },
        );
      } catch (error) {
        settleCoworkAcceptance(false);
        coworkTurnRun?.abandon(error);
        throw error;
      } finally {
        memoryDeliveryTracker.noteDispatchExit();
        resourceGuard?.release();
      }
      const modelRoutingNotice = autoRoutingNotices.get(
        autoRoutingTurnKey(req),
      );
      autoRoutingNotices.delete(autoRoutingTurnKey(req));
      return modelRoutingNotice ? { modelRoutingNotice } : {};
    }
    const chatState = getChatStateService();
    const alreadyAccepted = await chatState.hasMutation(
      { projectId, worktreeId },
      `${chatId}:${userMessageId}:accepted`,
    );
    if (alreadyAccepted) {
      if (canCommit)
        await chatState.repairAcceptedUserPrompt(
          req,
          buildTrustedUserPromptEvent(req),
          canCommit,
        );
      await clearUsageLimitedChat({ projectId, worktreeId, chatId });
      return { disposition: 'already_accepted' };
    }
    // CAN-1814 PR 7. The send-time auth preflight (`lib/auth-preflight.ts`)
    // refuses a turn whose required dependency is already known-broken, and
    // it knows exactly WHICH dependencies and HOW each is reconnected. That
    // verdict reaches the renderer as a typed result rather than a rejection
    // because `ipcRenderer.invoke` rejects with a `message` string only:
    // thrown, the refusal arrives as prose the user cannot act on, and the
    // reconnect card that renders this exact shape never appears.
    //
    // Only a PROVEN auth dead end is translated -- `describeTurnAuthRefusal`
    // returns `null` for anything else, so validation errors, org-policy
    // blocks, and dispatch failures keep rejecting as before.
    //
    // KNOWN LIMIT: this covers the send the renderer is awaiting. A message
    // the host QUEUES behind a live turn is preflighted again when it drains
    // (`dispatchLocalWorktreeChatMessageNow`), and that refusal has no IPC
    // call to return through -- `ChatQueueService.drain` swallows it, as it
    // does every other drain-time dispatch failure, so no card renders for it.
    //
    // The row itself is NOT lost: `dispatchDequeued` restores a row refused
    // by the preflight and republishes the queue with it, so the user's typed
    // follow-up stays visible and drains once the dependency is reconnected.
    // An earlier revision of this comment claimed 'nothing durable is
    // written', which was wrong -- the row had been durably enqueued by
    // `enqueueDurably` and was then durably deleted (CAN-1814 review).
    // Captured before the dispatch so the clear below can tell the entry this
    // send is resuming apart from a NEW one the dispatched turn records by
    // re-hitting the usage limit (which it can do before this line runs).
    const dispatchStartedAt = Date.now();
    try {
      assertChatPairingAuthorized(canCommit);
      req = withComposerPrompt(req, prompt);
      await (canCommit || remoteSend
        ? dispatchLocalWorktreeChatMessage(req, canCommit, remoteSend)
        : dispatchLocalWorktreeChatMessage(req));
    } catch (error) {
      if (error instanceof OllamaRefusedBeforeSaveError)
        return {
          refusedSend: { code: 'ollama_unavailable', message: error.message },
        };
      const harnessRefusal = findModelHarnessAssignmentsRefusal(error);
      if (harnessRefusal) {
        if (!event) throw error;
        return modelHarnessAssignmentsRefusalResult(event, harnessRefusal);
      }
      if (isModelGatewayRefusal(error))
        return {
          refusedSend: { code: error.code, message: error.message },
        };
      // CAN-6986: no background service answered before anything was saved.
      // A send with no IPC caller (a Cowork, Bot or Pipeline Editor turn the
      // queue dispatches) rethrows, so its own handler answers the refusal.
      if (isRefusedBeforeSave(error)) {
        if (!event) throw error;
        return backgroundServiceRefusalResult(event);
      }
      if (turnCouldNotStart(error))
        throw classifyError(error, 'external.service_unavailable');
      const refusedAuthDependencies = describeTurnAuthRefusal(error);
      if (!refusedAuthDependencies) throw error;
      return { refusedAuthDependencies };
    }
    // Deliberately AFTER the refusal check: a refused send never ran, so the
    // chat's usage-limit registry entry must survive it.
    await clearUsageLimitedChat(
      { projectId, worktreeId, chatId },
      { onlyIfDetectedBefore: dispatchStartedAt },
    );
    const modelRoutingNotice = autoRoutingNotices.get(autoRoutingTurnKey(req));
    autoRoutingNotices.delete(autoRoutingTurnKey(req));
    return {
      disposition: 'dispatched',
      ...(modelRoutingNotice ? { modelRoutingNotice } : {}),
    };
  };
  const dispatchChatMessageNow = withChatScopeActivity(
    (
      event,
      req,
      authorization,
      canCommit,
      remoteSend,
      _accepted,
      prompt,
      keptBotModeOrigins,
    ) =>
      dispatchChatMessageNowBody(
        event,
        req,
        authorization,
        false,
        canCommit,
        remoteSend,
        undefined,
        prompt,
        keptBotModeOrigins,
      ),
  );
  // Only the main-owned special-native dispatcher reaches this entry. The
  // caller revalidates captured sender provenance before dispatch; renderer
  // and Portal paths use the guarded public wrapper above.
  const dispatchMainOwnedAgentChatMessageNow = withChatScopeActivity(
    (event, req, authorization, canCommit, remoteSend, onTurnAccepted) =>
      dispatchChatMessageNowBody(
        event,
        req,
        authorization,
        true,
        canCommit,
        remoteSend,
        onTurnAccepted,
      ),
    { allowMainOwnedAgentInput: true },
  );
  setSpecialNativeChatDispatcher(
    async (
      request,
      authorization,
      canCommit,
      onTurnAccepted,
    ): Promise<void> => {
      const result = await dispatchMainOwnedAgentChatMessageNow(
        undefined,
        request,
        authorization,
        canCommit ?? authorization?.canDispatch,
        undefined,
        onTurnAccepted,
      );
      if (result.modelRoutingNotice) {
        autoRoutingNotices.set(
          autoRoutingTurnKey(request),
          result.modelRoutingNotice,
        );
      }
      if (result.refusedAuthDependencies)
        throw new TurnAuthPreflightBlockedError(
          result.refusedAuthDependencies.failures,
        );
    },
    {
      getMainWindow: accessors.getMainWindow,
      getAppAdvisorWindow: accessors.getAppAdvisorWindow,
      openAppAdvisorWindow: accessors.openAppAdvisorWindow,
      ensureAppAdvisorWindow: accessors.ensureAppAdvisorWindow,
    },
  );
  // INTERIM (CAN-9199 B2-A, Ruling 17:58 Q2): under `in_process` this body
  // still runs the send; under `daemon` the send and its turn launch run on
  // core-daemon (CQ-2b-1a). Remove the in-process body with the flip.
  registerIpcHandler<[ChatSendMessageRequest], ChatSendMessageResult>(
    IPC_CHANNELS.chatSendMessage,
    withChatScopeActivity(async (event, req, _authorization, canCommit) => {
      // The request as received: a mention send's caps measure this one.
      const received = req;
      // CAN-10162 C1c: the one place a renderer-routed Bot send's set enters.
      // It comes off every request here, before the untrusted-input check;
      // only this computer's own app window keeps it, below, on an
      // `app_advisor` send, and dispatch adds it as the main-owned
      // `botModeOrigins` after its own untrusted-input check.
      const { routedBotModeOrigins: routedOrigins, ...ingressReq } = req;
      req = ingressReq;
      assertUntrustedChatInput(req);
      if (
        req.watcherFired?.kind === DELEGATION_NOTICE_KIND &&
        req.watcherDeliveryId === undefined
      ) {
        throw new Error(
          'Delegation completion notices require a validated watcher delivery.',
        );
      }
      if (req.watcherDeliveryId !== undefined)
        validateId(req.watcherDeliveryId, 'watcherDeliveryId');
      let releaseRetryHold: (() => void) | undefined;
      let releaseEffortAdmission: (() => void) | undefined;
      // Dispatch rechecks authority at later awaits; every recheck can hold.
      try {
        if (req.watcherFired && req.watcherDeliveryId)
          await assertWatcherDeliveryIngress(req);
        assertChatPairingAuthorized(canCommit);
        // This handler receives composer sends. Internal services must opt in
        // explicitly so agent-authored messages cannot inherit user eligibility.
        // `agentSent` is main-owned provenance from a validated Portal origin
        // or an agent send, and `admittedApproval` what main admitted an
        // agent send against; a renderer can never supply either.
        const {
          resumesInterruptedTurn: _resumes,
          autoResume: _autoResume,
          agentSent: _agentSent,
          admittedApproval: _admitted,
          consolidatedWatcherUserMessageIds: _consolidatedWatcherIds,
          watcherPartSnapshots: _watcherPartSnapshots,
          turnSource: _turnSource,
          ...composerReq
        } = req;
        void _turnSource;
        void _resumes;
        void _autoResume;
        void _agentSent;
        void _admitted;
        void _consolidatedWatcherIds;
        void _watcherPartSnapshots;
        // CAN-10162 C1c: the Bots a send made for a Bot's tool call carries
        // come only from this computer's own app window, where main put them
        // on the call; a controller's or any other caller's are dropped.
        const botModeOrigins = keptRoutedBotModeOrigins(
          {
            initiationSource: req.initiationSource,
            routedBotModeOrigins: routedOrigins,
          },
          event !== undefined &&
            canCommit === undefined &&
            !isRemoteBridgeSender(event.sender) &&
            isOwnAppWindowMainFrame(event, [
              accessors.getMainWindow(),
              accessors.getAppAdvisorWindow(),
            ]),
        );
        req = {
          ...composerReq,
          initiationSource: isUsageInitiationSource(req.initiationSource)
            ? req.initiationSource
            : 'user',
        };
        // CAN-9199 CQ-2b-1a: under the daemon route nothing below runs. The
        // route check is synchronous, so an in-process send waits on nothing.
        const daemonRoute = resolveChatMessagingRoute()() === 'daemon';
        if (
          daemonRoute &&
          (hasPersistentEffort(req) ||
            (isPersistentComposerPrompt(req) &&
              isCodexPersistentSendRoute(req)))
        )
          throw canopyCapabilityUnavailableError();
        // CAN-6995: in process only; under the daemon route main builds no
        // chat state (its rows are daemon-owned).
        const chatState = daemonRoute ? null : getChatStateService();
        // CAN-10119: a live share message the owner attached must still be
        // in this chat's store; the turn resolves it from core by id. A retry
        // of a send already accepted is answered as accepted below, even if
        // the message was deleted since. Under the daemon route core-daemon's
        // send checks the store and its launch resolves the quote
        // (CAN-10172); main refuses only a send that isn't a person's own.
        if (carriesLiveShareQuote(req.text)) {
          validateId(req.projectId, 'projectId');
          validateId(req.worktreeId, 'worktreeId');
          validateId(req.chatId, 'chatId');
          validateId(req.userMessageId, 'userMessageId');
          await assertLiveShareQuoteAvailable(req, {
            daemonRoute,
            alreadyAccepted:
              chatState !== null &&
              (await chatState.hasMutation(
                req,
                `${req.chatId}:${req.userMessageId}:accepted`,
              )),
          });
        }
        const routed = daemonRoute
          ? await routeChatSendToDaemon(req, {
              caller: () =>
                event && chatCommandRuntime
                  ? chatCommandRuntime.resolveCaller(event)
                  : undefined,
              send: (params, options) => {
                if (!chatCommandRuntime)
                  throw canopyCapabilityUnavailableError();
                return chatCommandRuntime.dispatcher.instruction(
                  'core.chat.message.send',
                  params,
                  options,
                );
              },
              findWorkerRoot,
              resolveCwd: resolveWorktreeCwd,
              approvalRevision: chatTurnApprovalRevision,
              // The saved chat's mode, bounded by its live and pending mode,
              // as the in-process turn reads it (CAN-4469). The daemon holds
              // the chat here, so it is read through its state port.
              committedApprovalMode: async (chat) =>
                (
                  await resolveChatTurnApprovalAuthority(chat, {
                    checkAdmission: false,
                    readTab: readDaemonSendTab,
                  })
                ).chatApprovalMode,
            })
          : undefined;
        if (routed) return routed;
        // The daemon route answered or threw above; nothing below runs there.
        if (chatState === null) throw canopyCapabilityUnavailableError();
        const remoteSender = event
          ? resolveRemoteBridgeSender(event.sender)
          : null;
        // Another device's send carries its own model and Auto. On a started
        // chat it never moves the chat to another provider (CAN-8169). It is
        // decided once, before it changes anything else; refused, its draft
        // is handed back. Its model pin runs in the send body as a remote
        // model change (CAN-8210).
        let remoteSend = false;
        if (
          remoteSender !== null &&
          !isBotProjectId(req.projectId) &&
          req.projectId !== PIPELINE_EDITOR_PROJECT_ID
        ) {
          // Every remote send's IDs are checked before it changes anything.
          validateId(req.projectId, 'projectId');
          validateId(req.worktreeId, 'worktreeId');
          validateId(req.chatId, 'chatId');
          validateId(req.userMessageId, 'userMessageId');
          validateOptionalRepoId(req.selectedRepoId, 'selectedRepoId');
        }
        if (remoteSender !== null) {
          // A Bot or pipeline editor send's ids too, before its chat is read.
          validateId(req.projectId, 'projectId');
          validateId(req.worktreeId, 'worktreeId');
          validateId(req.chatId, 'chatId');
          validateId(req.userMessageId, 'userMessageId');
        }
        if (
          remoteSender !== null &&
          event &&
          remoteBridgeHasLegacyEffort(event.sender)
        ) {
          assertChatScopeAcceptsTurns(req.projectId, req.worktreeId);
          // A refused effort check must leave the previous retry available.
          // Hold its handoff until this send cancels it or exits.
          releaseRetryHold = holdTransientRetryForPairedSend(req);
          try {
            releaseEffortAdmission =
              await chatState.acquireLegacyEffortAdmission(req, {
                request: req,
              });
          } catch (error) {
            // A retry of a durable send still runs mention validation and
            // prompt repair below, even after the chat changed effort.
            if (
              !(error instanceof LegacyEffortRefusal) ||
              !(await chatState.hasMutation(
                req,
                `${req.chatId}:${req.userMessageId}:accepted`,
              ))
            )
              throw error;
          }
          assertChatPairingAuthorized(canCommit);
        }
        let prompt: ComposerPrompt;
        if (isPersistentComposerPrompt(req)) {
          validateId(req.chatId, 'chatId');
          validateId(req.userMessageId, 'userMessageId');
          if (remoteSender !== null)
            releaseRetryHold ??= holdTransientRetryForPairedSend(req);
          if (
            !(await chatState.hasMutation(
              req,
              `${req.chatId}:${req.userMessageId}:accepted`,
            ))
          ) {
            const tab = await readCanonicalChatTab(
              req.projectId,
              req.worktreeId,
              req.chatId,
              false,
              true,
            );
            const model =
              req.modelSelectionMode === 'auto'
                ? undefined
                : await resolveComposerModel(req, tab);
            prompt = await admitCodexPersistentPrompt(
              req,
              req.chatId,
              composerSelection(req, tab, model),
              codexPersistentPromptText(req.text) ?? '',
              event && remoteBridgeHasLegacyEffort(event.sender),
            );
          }
          assertChatPairingAuthorized(canCommit);
        }
        // Once admitted, keep the worktree's existing cancellation point
        // before model decisions and stored reads (CAN-9255).
        if (
          remoteSender !== null &&
          !isBotProjectId(req.projectId) &&
          req.projectId !== PIPELINE_EDITOR_PROJECT_ID &&
          !isCoworkWorkspace(req.projectId)
        )
          cancelTransientRetryForChat(req, 'manual-send');
        if (
          remoteSender !== null &&
          !isBotProjectId(req.projectId) &&
          req.projectId !== PIPELINE_EDITOR_PROJECT_ID &&
          (req.model !== undefined || req.modelSelectionMode === 'auto')
        ) {
          const refusal = await decideRemoteSend(req);
          // That decision awaited: the pairing must still hold before the
          // send changes anything else.
          assertChatPairingAuthorized(canCommit);
          if (refusal !== null) return remoteSendRefusalResult(event, refusal);
          remoteSend = true;
        }
        // A full-control desktop writes a chat's instructions itself
        // (CAN-9213); every other controller, an unknown one included, sends
        // only those stored here. Read after the earlier turn's retry is
        // cancelled, which happens before any wait.
        if (
          remoteSender !== null &&
          !(event !== undefined && remoteBridgeIsFullControl(event.sender))
        ) {
          req = await withStoredPendingSystemInstructions(req);
          // That read awaited: the pairing must still hold before the send
          // changes anything (CAN-9188).
          assertChatPairingAuthorized(canCommit);
        }
        // Every controller, a full-control desktop included, resumes only
        // this computer's own provider session (CAN-9343).
        if (remoteSender !== null) {
          req = await withStoredProviderSession(req);
          assertChatPairingAuthorized(canCommit);
        }
        // A browser may mention a file by its root and a path inside it
        // (CAN-8398 R-a2), resolved against this send's own roots.
        const mentionRuntime =
          remoteSender !== null && event !== undefined
            ? admitFileMentions(received)
            : null;
        if (mentionRuntime !== null && event !== undefined) {
          // A retry of an accepted send is answered from its receipt below,
          // so a mention that no longer resolves can't fail it: the receipt
          // is read once resolution fails, so an original accepted
          // meanwhile counts too.
          const sent = req;
          req = await withRootRelativeFileReferences(
            sent,
            event,
            mentionRuntime,
          ).catch(async (error: unknown) => {
            // shortcut: an original accepted after this read still gets the retry refused; serialize send admission like chat:command's to close it.
            const accepted = await chatState.hasMutation(
              sent,
              `${sent.chatId}:${sent.userMessageId}:accepted`,
            );
            if (!accepted) throw error;
            return {
              ...sent,
              fileReferences: sent.fileReferences?.filter(
                (reference) => !('file' in reference),
              ),
            };
          });
          assertChatPairingAuthorized(canCommit);
        }
        getStoppedTurnResumeService().invalidateForNewTurn(
          req,
          req.userMessageId,
        );
        // Renderer tools for this chat run where the user sent it from.
        validateId(req.chatId, 'chatId');
        noteChatDriver(req.chatId, remoteSender);
        // BOTS-25 phase 02c (R8-D02): a Bot chat message the person typed in
        // this computer's own app window. Only such a turn may use the
        // Bot's memory; a bridge, Portal or paired-viewer send, a watcher
        // delivery and an automation or hook source are never marked.
        if (
          isBotProjectId(req.projectId) &&
          event !== undefined &&
          remoteSender === null &&
          isOwnAppWindowMainFrame(event, [
            accessors.getMainWindow(),
            accessors.getAppAdvisorWindow(),
          ]) &&
          req.watcherFired === undefined &&
          req.watcherDeliveryId === undefined &&
          req.hiddenContext?.kind !== 'canopy-watcher-event' &&
          resolvePresentationSource(req, 'user') === 'user'
        ) {
          validateId(req.userMessageId, 'userMessageId');
          markLocalPersonBotMessage({
            projectId: req.projectId,
            chatId: req.chatId,
            userMessageId: req.userMessageId,
          });
        }
        if (
          isCoworkWorkspace(req.projectId) ||
          isBotProjectId(req.projectId) ||
          req.projectId === PIPELINE_EDITOR_PROJECT_ID
        ) {
          validateId(req.projectId, 'projectId');
          validateId(req.worktreeId, 'worktreeId');
          validateId(req.chatId, 'chatId');
          validateId(req.userMessageId, 'userMessageId');
          const alreadyAccepted = await chatState.hasMutation(
            req,
            `${req.chatId}:${req.userMessageId}:accepted`,
          );
          if (alreadyAccepted) {
            if (canCommit)
              await chatState.repairAcceptedUserPrompt(
                req,
                buildTrustedUserPromptEvent(req),
                canCommit,
              );
            return { disposition: 'already_accepted' };
          }
          assertChatPairingAuthorized(canCommit);
          const localSendReq = {
            ...withComposerPrompt(req, prompt),
            ...(botModeOrigins === undefined ? {} : { botModeOrigins }),
            ...(req.projectId === PIPELINE_EDITOR_PROJECT_ID
              ? { assistantMode: 'pipeline-editor' as const }
              : {}),
            // Another computer's input (CAN-8335); see the send body.
            ...(remoteSender === null
              ? {}
              : {
                  remoteInput: true as const,
                  ...(event && remoteBridgeHasLegacyEffort(event.sender)
                    ? { legacyCodexEffort: true as const }
                    : {}),
                  ...(event ? remoteSenderLabelOption(event.sender) : {}),
                }),
          };
          await (canCommit || remoteSend
            ? dispatchLocalWorktreeChatMessage(
                localSendReq,
                canCommit,
                remoteSend,
              )
            : dispatchLocalWorktreeChatMessage(localSendReq));
          const modelRoutingNotice = autoRoutingNotices.get(
            autoRoutingTurnKey(req),
          );
          autoRoutingNotices.delete(autoRoutingTurnKey(req));
          return {
            disposition: 'dispatched',
            ...(modelRoutingNotice ? { modelRoutingNotice } : {}),
          };
        }
        return await dispatchChatMessageNow(
          event,
          req,
          undefined,
          canCommit,
          remoteSend,
          undefined,
          prompt,
          botModeOrigins,
        );
      } catch (error) {
        if (error instanceof WatcherDeliveryHeldError)
          return {
            watcherDeliveryHeld: {
              outcome: error.outcome,
              reason: error.reason,
            },
          };
        if (
          error instanceof WorkflowChatSendRefusedError ||
          isModelGatewayRefusal(error)
        )
          return {
            refusedSend: { code: error.code, message: error.message },
          };
        const harnessRefusal = findModelHarnessAssignmentsRefusal(error);
        if (harnessRefusal)
          return modelHarnessAssignmentsRefusalResult(event, harnessRefusal);
        if (isRefusedBeforeSave(error))
          return await backgroundServiceRefusalResult(event);
        if (turnCouldNotStart(error))
          throw classifyError(error, 'external.service_unavailable');
        throw error;
      } finally {
        releaseRetryHold?.();
        releaseEffortAdmission?.();
      }
    }),
    {
      onWorkflowScopeAccessDenied: (error) => {
        const refusal = new WorkflowChatSendRefusedError(error.message);
        return {
          refusedSend: { code: refusal.code, message: refusal.message },
        };
      },
    },
  );

  // The composer's usage popover asks for the live session's context
  // breakdown as it opens; chats without a live Claude session answer null.
  registerIpcHandler<
    [ChatContextUsageRequest],
    ChatContextUsageBreakdown | null
  >(IPC_CHANNELS.chatGetContextUsage, async (_event, req) => {
    validateId(req.projectId, 'projectId');
    validateId(req.worktreeId, 'worktreeId');
    validateId(req.chatId, 'chatId');
    // CAN-9199 B2-B: under the daemon agent host route the daemon holds the
    // live sessions; no in-process fallback.
    const routed = await readDaemonChatSessionContextUsage(req);
    if (routed) return routed.usage;
    return getContextUsageForSession(req.projectId, req.worktreeId, req.chatId);
  });

  // INTERIM (CAN-9199 B2-A, Ruling 17:58 Q2): Stop stays in process, as
  // chat:send-message, except that under `daemon` a turn this computer
  // launched there is stopped exactly by its attempt (CQ-2b-1a Stop).
  registerIpcHandler<[ChatCancelIpcRequest], ChatCancelResult>(
    IPC_CHANNELS.chatCancel,
    async (event, req) => {
      // Main's own Stop, for a turn that runs in this process.
      const stopInMain = async (): Promise<ChatCancelResult> => {
        if (req.expectedUserMessageId !== undefined) {
          // A one-window session's Stop ends only the running turn; it never
          // withdraws a queued message, which would drain the queue (CAN-7854).
          const runningTurnOnly = remoteBridgeIsOneWindow(event.sender);
          if (runningTurnOnly) {
            const stillAuthorized = remoteBridgeCommitGuard(event.sender);
            validateId(req.projectId, 'projectId');
            validateId(req.worktreeId, 'worktreeId');
            validateId(req.chatId, 'chatId');
            // A turn its managed terminal runs is outside the chat queue, in a
            // worktree or a Work Entry, so this Stop could not reach it: refuse
            // it rather than answer that it is not running. Read from the live
            // terminals only, so a Stop for a deleted chat opens no storage.
            if (await hasLiveClaudeTerminalTurn(req))
              throw classifyError(
                new Error(
                  'This chat runs in a terminal on the other computer. Stop it there.',
                ),
                'input.not_accepted',
              );
            // That check awaited: stop only while the session's pairing still
            // holds. A Stop sends no input; holding the rest of the stop and
            // the queue it releases to the pairing comes with CAN-7877.
            if (stillAuthorized?.() !== true)
              throw new Error('This session is no longer paired.');
          }
          // Only that turn, never a newer one (CAN-5985).
          return stopExactChatTurn(req, req.expectedUserMessageId, {
            validateId,
            isCoworkWorkspace,
            stopActiveTurn: (request, expected) =>
              stopChatForUser(request, getWindow, expected),
            cancelWorktreeTurn: (request) =>
              cancelWorktreeChatTurn(request, { runningTurnOnly }),
          });
        }
        const result = await stopChatForUser(req, getWindow);
        return result ?? {};
      };
      const onDaemon = resolveChatTurnCancelRoute()() === 'daemon';
      const stoppedOnDaemon = onDaemon
        ? await stopDaemonLaunchedTurn(req, {
            caller: () => chatCommandRuntime?.resolveCaller(event),
            oneWindow: remoteBridgeIsOneWindow(event.sender),
            inMain: {
              hasTurn: () => hasChatTurnToStop(req),
              stop: stopInMain,
            },
            // The host checked the controller's channel and arguments before
            // replay. Recheck pairing here, immediately before cancellation.
            remoteStopAuthorized: () =>
              remoteBridgeCommitGuard(event.sender)?.() === true,
            cancelRetry: async (): Promise<void> => {
              assertWritableScope(req.projectId);
              validateId(req.projectId, 'projectId');
              validateId(req.worktreeId, 'worktreeId');
              validateId(req.chatId, 'chatId');
              await cancelDaemonChatTransientRetry(req).catch(
                (error: unknown) =>
                  logMainProcessWarn(
                    '[chat-stop] Daemon retry cancel failed',
                    error,
                  ),
              );
            },
          })
        : undefined;
      return stoppedOnDaemon ?? stopInMain();
    },
  );

  registerIpcHandler<
    [ChatResumeStoppedTurnRequest],
    ChatResumeStoppedTurnResult
  >(IPC_CHANNELS.chatResumeStoppedTurn, async (event, req) => {
    assertWritableScope(req.projectId);
    validateId(req.projectId, 'projectId');
    validateId(req.worktreeId, 'worktreeId');
    validateId(req.chatId, 'chatId');
    validateId(req.userMessageId, 'userMessageId');
    validateOptionalRepoId(req.selectedRepoId, 'selectedRepoId');
    assertChatScopeAcceptsTurns(req.projectId, req.worktreeId);
    const legacyEffort =
      event?.sender !== undefined && remoteBridgeHasLegacyEffort(event.sender);
    if (
      legacyEffort &&
      (await readLegacyIncompatibleEffort(
        req.projectId,
        req.worktreeId,
        req.chatId,
      ))
    )
      throw new Error(LEGACY_PERSISTENT_EFFORT_REFUSAL);
    // CAN-9199 B2-A: under the daemon agent host route the daemon made the
    // offer at its own Stop and resumes it; no in-process fallback.
    const routed = await resumeDaemonStoppedChatTurn(req);
    if (routed) return routed;
    const resumeService = getStoppedTurnResumeService();
    return getChatStateService().runWithScopeActivity(
      { projectId: req.projectId, worktreeId: req.worktreeId },
      () =>
        resumeService.resume(req, async (attemptId, isCurrent) => {
          // Resume from main-owned canonical metadata. The renderer may have
          // missed the provider session-init update that made this offer safe,
          // and its stale snapshot must not turn a resume into a fresh chat.
          const canonicalDispatch = await buildExistingTabDispatchOptions(
            req.projectId,
            req.worktreeId,
            req.chatId,
          );
          if (legacyEffort && hasPersistentEffort(canonicalDispatch))
            throw new Error(LEGACY_PERSISTENT_EFFORT_REFUSAL);
          // Resume is an ordinary admission: its D precedes every prompt and
          // start effect. A blocked admission fails retryably below.
          const admission = await getChatQueueService().admitDirectDispatch(
            req,
            req.userMessageId,
          );
          if (!admission)
            throw new Error('Another turn owns this chat; Resume must wait.');
          // A newer turn may supersede this resume while canonical metadata is
          // loading. No await follows this check before the queue reservation.
          if (
            !isCurrent() ||
            !resumeService.markDispatchStarted(
              req,
              req.userMessageId,
              attemptId,
            )
          ) {
            admission.release();
            return false;
          }
          try {
            await resumeStoppedWorktreeChatTurn(
              {
                projectId: req.projectId,
                worktreeId: req.worktreeId,
                chatId: req.chatId,
                userMessageId: req.userMessageId,
                ...canonicalDispatch,
                ...(legacyEffort ? { legacyCodexEffort: true } : {}),
              },
              attemptId,
              {
                getWindow,
                ...(admission.authorization
                  ? {
                      queueDispatch: { authorization: admission.authorization },
                    }
                  : {}),
              },
            );
          } catch (error) {
            admission.release();
            throw error;
          }
          admission.handedOff();
          return true;
        }),
    );
  });

  const queueCommandDispatchFor = (
    event: IpcMainInvokeEvent | undefined,
    dispatch: CanonicalChatCommandDispatch,
    refuseUnapplied = true,
  ): QueueCommandDispatch => {
    const canCommit = captureRemotePairingGuard(event);
    if (!canCommit) return dispatch;
    return async (command) => {
      const result = await dispatch(command, {
        canCommitSend: canCommit,
        ...(event && remoteBridgeHasLegacyEffort(event.sender)
          ? { legacyCodexEffort: true }
          : {}),
        // A queued message another computer edits is that computer's input
        // (CAN-8335), named from this computer's pairing record (CAN-7947).
        remoteInput: true,
        // A one-window controller acts only on live queued rows, never a
        // terminal's retained input (CAN-8532).
        ...(event && remoteBridgeIsOneWindow(event.sender)
          ? { queueLiveRowsOnly: true as const }
          : {}),
        ...(event ? remoteSenderLabelOption(event.sender) : {}),
        // Its session owns the edit holds it takes (CAN-8548).
        ...(event ? remoteHoldOwnerOption(event.sender) : {}),
      });
      if (result.outcome === 'rejected' && !canCommit())
        throw new ChatSendAuthorizationRevokedError();
      if (
        refuseUnapplied &&
        result.outcome === 'rejected' &&
        result.reason === LEGACY_PERSISTENT_EFFORT_REFUSAL
      )
        throw classifyError(new Error(result.reason), 'input.not_accepted');
      // Another computer acts on a row it saw: one that's gone, changed or
      // refused is a refusal it can show, never a silent success (CAN-8532).
      if (
        refuseUnapplied &&
        result.outcome !== 'applied' &&
        result.outcome !== 'already_applied'
      )
        throw classifyError(
          new Error('The queued message changed. Refresh and try again.'),
          'external.state_changed',
        );
      return result;
    };
  };

  registerIpcHandler<[ChatQueueEditRequest], void>(
    IPC_CHANNELS.chatQueueEdit,
    async (event, request) => {
      assertUntrustedChatInput(request);
      assertWritableScope(request.projectId);
      validateId(request.projectId, 'projectId');
      validateId(request.worktreeId, 'worktreeId');
      validateId(request.chatId, 'chatId');
      validateId(request.entryId, 'entryId');
      await projectQueueEdit(
        request,
        queueCommandDispatchFor(event, dispatchCanonicalChatQueueUpdate),
      );
    },
  );

  registerIpcHandler<[ChatQueueEntryRequest], void>(
    IPC_CHANNELS.chatQueueCancel,
    async (event, request) => {
      assertWritableScope(request.projectId);
      validateId(request.projectId, 'projectId');
      validateId(request.worktreeId, 'worktreeId');
      validateId(request.chatId, 'chatId');
      validateId(request.entryId, 'entryId');
      await projectQueueCancel(
        request,
        queueCommandDispatchFor(event, dispatchCanonicalChatQueueCancel),
      );
    },
  );

  registerIpcHandler<[ChatQueueForceRequest], void>(
    IPC_CHANNELS.chatQueueForce,
    async (event, request) => {
      assertWritableScope(request.projectId);
      validateId(request.projectId, 'projectId');
      validateId(request.worktreeId, 'worktreeId');
      validateId(request.chatId, 'chatId');
      validateId(request.entryId, 'entryId');
      const { releaseHold, ...forced } = request;
      // Only a Run now pressed in this computer's window may release a held
      // remote row (CAN-7947), and only this call's force: it travels as a
      // host-only execution option, never in the command.
      if (releaseHold !== undefined && captureRemotePairingGuard(event))
        throw new Error('Only this computer can send a held message.');
      let result: ChatCommandResult | undefined;
      await projectQueueForce(
        forced,
        releaseHold === true
          ? async (command): Promise<ChatCommandResult> =>
              (result = await dispatchCanonicalChatQueueForce(command, {
                releaseHold,
              }))
          : queueCommandDispatchFor(event, dispatchCanonicalChatQueueForce),
      );
      // A held row that stays held (it changed since it was shown, or can't
      // run now) says so, rather than nothing happening.
      if (
        result !== undefined &&
        result.outcome !== 'applied' &&
        result.outcome !== 'already_applied'
      )
        throw new Error(
          'This message changed or can’t be sent yet. Check it, then try Run now again.',
        );
    },
  );

  registerIpcHandler<[ChatQueueSetEditLockRequest], void>(
    IPC_CHANNELS.chatQueueSetEditLock,
    async (event, request) => {
      assertWritableScope(request.projectId);
      validateId(request.projectId, 'projectId');
      validateId(request.worktreeId, 'worktreeId');
      validateId(request.chatId, 'chatId');
      validateId(request.entryId, 'entryId');
      // A refused hold keeps the queue's own reason, such as another editor
      // holding the row (CAN-8532).
      await projectQueueEditLock(
        request,
        queueCommandDispatchFor(event, dispatchCanonicalChatQueueUpdate, false),
      );
    },
  );

  registerIpcHandler<[ChatQueueSnapshotRequest], ChatQueueUpdatedEvent[]>(
    IPC_CHANNELS.chatQueueGetSnapshot,
    async (_event, request) => {
      validateId(request.projectId, 'projectId');
      validateId(request.worktreeId, 'worktreeId');
      // CAN-9199 B2-A: under the daemon agent host route the daemon owns the
      // queue; no in-process fallback.
      return (
        (await readDaemonChatQueueSnapshot(request)) ??
        getChatQueueService().getWorktreeSnapshots(
          request.projectId,
          request.worktreeId,
        )
      );
    },
  );

  registerIpcHandler<[ChatCancelRequest], void>(
    IPC_CHANNELS.chatTransientRetryCancel,
    async (_event, req) => {
      assertWritableScope(req.projectId);
      validateId(req.projectId, 'projectId');
      validateId(req.worktreeId, 'worktreeId');
      validateId(req.chatId, 'chatId');
      // CAN-9908: under the daemon agent host route the daemon's scheduler
      // owns daemon-hosted turns' retries; no in-process fallback.
      const target = {
        projectId: req.projectId,
        worktreeId: req.worktreeId,
        chatId: req.chatId,
      };
      if (await cancelDaemonChatTransientRetry(target)) return;
      cancelTransientRetryForChat(req, 'banner-dismiss');
    },
  );

  registerIpcHandler<[], ReturnType<typeof getTransientRetryStateSnapshot>>(
    IPC_CHANNELS.chatTransientRetryGetSnapshot,
    // CAN-9908: the daemon's retries under the daemon route.
    async () =>
      (await readDaemonChatTransientRetrySnapshot()) ??
      getTransientRetryStateSnapshot(),
  );

  registerIpcHandler<
    [PreparePlanFileSystemInstructionRequest],
    PreparePlanFileSystemInstructionResponse
  >(IPC_CHANNELS.chatPreparePlanFileSystemInstruction, async (_event, req) => {
    validateId(req.planId, 'planId');
    validateId(req.projectId, 'projectId');
    validateId(req.worktreeId, 'worktreeId');
    if (
      req.purpose !== undefined &&
      !PLAN_FILE_INSTRUCTION_PURPOSES.has(req.purpose)
    ) {
      throw new Error('Invalid purpose for plan file system instruction.');
    }
    if (
      req.viewedRevisionNumber !== undefined &&
      (!Number.isSafeInteger(req.viewedRevisionNumber) ||
        req.viewedRevisionNumber <= 0)
    ) {
      throw new Error('viewedRevisionNumber must be a positive safe integer.');
    }
    const instruction = await buildPlanFileSystemInstruction(req);
    return instruction ? { instruction } : {};
  });

  registerIpcHandler<[ChatResetToPointRequest], ChatResetToPointResponse>(
    IPC_CHANNELS.chatResetToPoint,
    async (_event, req) => {
      assertWritableScope(req.projectId);
      validateId(req.projectId, 'projectId');
      validateId(req.worktreeId, 'worktreeId');
      validateId(req.chatId, 'chatId');
      validateId(req.userMessageId, 'userMessageId');
      // CAN-9199 B3-E: the daemon resets under the daemon route, its own
      // retry cancel included; no in-process fallback.
      const routed = await resetDaemonChatToPoint<PersistedChatTab>(req);
      if (routed) return routed;
      cancelTransientRetryForChat(
        {
          projectId: req.projectId,
          worktreeId: req.worktreeId,
          chatId: req.chatId,
        },
        'reset-to-point',
      );
      const tab = await resetChatToPoint({
        projectId: req.projectId,
        worktreeId: req.worktreeId,
        chatId: req.chatId,
        userMessageId: req.userMessageId,
      });
      return { tab };
    },
  );

  registerIpcHandler<
    [CancelQueuedHookChatRequest],
    CancelQueuedHookChatResponse
  >(IPC_CHANNELS.chatCancelQueuedHookChat, (_event, req) => {
    validateId(req.queueId, 'queueId');
    return cancelQueuedHookChatInDaemon(req.queueId);
  });

  registerIpcHandler<[ForceQueuedHookChatRequest], ForceQueuedHookChatResponse>(
    IPC_CHANNELS.chatForceQueuedHookChat,
    (_event, req) => {
      validateId(req.queueId, 'queueId');
      return forceQueuedHookChatInDaemon(req.queueId);
    },
  );

  registerIpcHandler<
    [SetQueuedHookChatInterfaceModeRequest],
    SetQueuedHookChatInterfaceModeResponse
  >(IPC_CHANNELS.chatSetQueuedHookChatInterfaceMode, (_event, req) => {
    validateId(req.projectId, 'projectId');
    validateId(req.worktreeId, 'worktreeId');
    validateId(req.chatId, 'chatId');
    assertWritableScope(req.projectId);
    if (
      req.interfaceMode !== 'canopy' &&
      req.interfaceMode !== 'claude-code' &&
      req.interfaceMode !== 'auto'
    ) {
      throw new Error('Unsupported interface mode.');
    }
    return setQueuedHookChatInterfaceModeInDaemon(req);
  });

  registerIpcHandler<[ChatLoadTabsRequest], ChatActiveSessions>(
    IPC_CHANNELS.chatActiveSessions,
    async (_event, req) => {
      validateId(req.projectId, 'projectId');
      validateId(req.worktreeId, 'worktreeId');
      // CAN-9199 B2-B: the daemon's live sessions under the daemon route.
      const routed = await readDaemonChatActiveSessions(req);
      if (routed) return routed;
      return {
        activeChatIds: getActiveChatIds(req.projectId, req.worktreeId),
        sessions: getActiveSessionInfos(req.projectId, req.worktreeId),
      };
    },
  );

  registerIpcHandler<
    [GenerateHandoffSummaryRequest],
    GenerateHandoffSummaryResponse
  >(IPC_CHANNELS.chatGenerateHandoffSummary, async (event, req) => {
    // Another computer's request runs only while it's still paired.
    const stillPaired = remoteBridgeCommitGuard(event.sender);
    validateId(req.projectId, 'projectId');
    validateId(req.worktreeId, 'worktreeId');
    if (req.chatId !== undefined) {
      validateId(req.chatId, 'chatId');
    }
    let workOwner: ReturnType<typeof resolveSessionWorkOwner> | undefined;
    if (req.chatId) {
      const sourceSession = {
        projectId: req.projectId,
        worktreeId: req.worktreeId,
        chatId: req.chatId,
      };
      captureSessionWorkOwner(sourceSession);
      workOwner = resolveSessionWorkOwner(sourceSession);
    }
    const preferences = await readPreferencesFile();
    const resolvedModel = resolveHandoffSummaryModel(
      req.useDefaultModel,
      preferences.handoffSummaryModel,
    );
    if ('refusal' in resolvedModel) return resolvedModel.refusal;
    const { model } = resolvedModel;
    const thinkingLevel = preferences.handoffSummaryThinkingLevel ?? 'off';
    // Gateway policy can route a Claude selection onto Codex. Capture its
    // defaults now; the resolved harness decides whether to use them.
    const modelConfig = resolveProviderModelConfig(
      'codex',
      { thinkingLevel },
      preferences.providerModelConfigDefaults,
    );
    await guardBotEntry(req.projectId);
    const cwd = resolveWorktreeCwd(req.projectId, req.worktreeId);
    const kind = readHandoffSummaryKind(req.kind);
    let conversationText = req.conversationText;
    // An oversized chat's summary is also built here, from the bounded text
    // of its transcript: no image, file body or tool output is sent, so the
    // summary request can't pass the size limit the chat did (CAN-10317).
    const hostBuiltChatId =
      kind === 'continue-on-other-harness' || kind === 'oversized-chat'
        ? req.chatId
        : undefined;
    // One handle for this computer's transcript and its summary memo.
    const chatState = hostBuiltChatId ? getChatStateService() : undefined;
    let summaryGeneration = 0;
    if (hostBuiltChatId && chatState) {
      conversationText = await chatState.consumeTranscript(
        { projectId: req.projectId, worktreeId: req.worktreeId },
        hostBuiltChatId,
        false,
        buildHandoffSummaryInputFromTranscript,
      );
      if (kind === 'continue-on-other-harness')
        summaryGeneration = chatState.beginContinuationSummary();
    }
    const taskKey = `helper:handoff-summary:${req.projectId}/${req.worktreeId}/${req.chatId ?? 'unspecified'}:${Date.now()}`;
    startObservedHelperTask({
      taskKey,
      eventType: 'chat_handoff_summary',
      label: handoffSummaryAuditLabel(kind),
      model,
      modelConfig,
      auditContext: {
        projectId: req.projectId,
        worktreeId: req.worktreeId,
      },
      chatId: req.chatId,
      linkTarget: buildHandoffSummaryLinkTarget(req),
    });
    try {
      if (stillPaired?.() === false)
        throw new Error('This computer is no longer paired with that one.');
      const result = await generateHandoffSummary(conversationText, {
        model,
        thinkingLevel,
        modelConfig,
        cwd,
        workspaceId: req.projectId,
        ...(workOwner ? { workOwner: await workOwner } : {}),
        observabilityTaskKey: taskKey,
      });
      getExecutionObservabilityIngest().finalizeObservedTask(
        taskKey,
        'success',
        undefined,
        result.usage,
      );
      // Another computer's continuation forks with this summary (CAN-9101).
      if (
        kind === 'continue-on-other-harness' &&
        hostBuiltChatId &&
        chatState &&
        stillPaired?.() !== false
      )
        chatState.rememberContinuationSummary(
          { projectId: req.projectId, worktreeId: req.worktreeId },
          hostBuiltChatId,
          summaryGeneration,
          conversationText,
          result.text,
        );
      return { summary: result.text };
    } catch (error) {
      // A model-policy refusal is finalized inside the helper before throwing.
      // Finalization is idempotent, so this apparent second finalize is a no-op
      // for that path and remains necessary for all other failures.
      getExecutionObservabilityIngest().finalizeObservedTask(
        taskKey,
        'failure',
        error instanceof Error ? error.message : String(error),
        getStructuredHelperQueryErrorUsage(error),
      );
      if (error instanceof HandoffModelUnavailableError) {
        return handoffModelUnavailableResponse(error);
      }
      throw error;
    }
  });

  registerIpcHandler<[ForkCodexThreadRequest], ForkCodexThreadResponse>(
    IPC_CHANNELS.chatForkCodexThread,
    async (_event, req) => {
      assertWritableScope(req.projectId);
      validateId(req.projectId, 'projectId');
      validateId(req.worktreeId, 'worktreeId');
      validateId(req.chatId, 'chatId');
      if (req.sourceProjectId) {
        validateId(req.sourceProjectId, 'sourceProjectId');
      }
      if (req.sourceWorktreeId) {
        validateId(req.sourceWorktreeId, 'sourceWorktreeId');
      }
      if (req.sourceChatId) {
        validateId(req.sourceChatId, 'sourceChatId');
      }
      validateOptionalRepoId(req.selectedRepoId, 'selectedRepoId');
      if (!req.sourceThreadId || typeof req.sourceThreadId !== 'string') {
        throw new Error('sourceThreadId is required');
      }
      await guardBotEntry(req.projectId);
      const cwd = isBotProjectId(req.projectId)
        ? resolveWorktreeCwd(req.projectId, req.worktreeId)
        : resolveWorktreeCwd(req.projectId, req.worktreeId, req.selectedRepoId);
      const preferences = await readPreferencesFile().catch(() => null);
      const isStandalone = isCoworkWorkspace(req.projectId);
      const codexMultiAgentEnabled = isBotProjectId(req.projectId)
        ? preferences?.codexMultiAgentAppAdvisorEnabled
        : preferences?.[
            isStandalone
              ? 'codexMultiAgentStandaloneChatsEnabled'
              : 'codexMultiAgentWorktreeChatsEnabled'
          ];
      const modelConfig = buildModelConfigInput(req.modelConfig, {
        codexFastModeEnabled: req.codexFastModeEnabled,
      });
      const forkedThreadId = await forkCodexThreadByIdViaOneShot({
        cwd,
        projectId: req.projectId,
        worktreeId: req.worktreeId,
        chatId: req.chatId,
        sourceThreadId: req.sourceThreadId,
        ...(req.sourceProjectId
          ? { sourceProjectId: req.sourceProjectId }
          : {}),
        ...(req.sourceWorktreeId
          ? { sourceWorktreeId: req.sourceWorktreeId }
          : {}),
        ...(req.sourceChatId ? { sourceChatId: req.sourceChatId } : {}),
        ...(req.pluginSelections
          ? { pluginSelections: req.pluginSelections }
          : {}),
        codexMultiAgentEnabled,
        codexMaxConcurrentSubagents: preferences?.codexMaxConcurrentSubagents,
        modelConfig: resolveProviderModelConfig(
          'codex',
          { modelConfig },
          preferences?.providerModelConfigDefaults,
        ),
        onForked: async (threadId) => {
          await commitCanonicalTabSettings(
            req.projectId,
            req.worktreeId,
            req.chatId,
            { sdkSessionId: threadId },
            { requireExisting: true },
          );
        },
      });
      return { forkedThreadId };
    },
  );

  trackSettledChatQuestions();
  // A remote controller's bridge settles neither a secret nor a
  // person-only question (CAN-7865), and is told why. Its answer, dismissal
  // or plan-exit decision settles a waiting turn only while its pairing
  // holds (CAN-7877).
  // CAN-9199 B2-A (Ruling 17:58 Q1): under the daemon agent host route the
  // daemon holds the question; main finds its chat in the daemon snapshot of
  // the asking window's declared scopes. An unknown or stale request id, or
  // a remote controller's answer, is refused typed; no in-process fallback.
  const respondOnDaemon = (
    event: IpcMainInvokeEvent,
    options: ReturnType<typeof remoteQuestionOptions>,
    requestId: string,
    answers?: McpAnswerUserRequest['answers'],
  ): Promise<true | null> => {
    const interest = recordedChatInterest(event.sender);
    return respondDaemonChatQuestion({
      requestId,
      ...(answers && { answers }),
      chats: interest ? [...interest.focused, ...interest.warm] : [],
      remote:
        options.remoteController === true ||
        options.canCommitSend !== undefined,
    });
  };
  registerIpcHandler<[McpAnswerUserRequest], McpAnswerUserResponse>(
    IPC_CHANNELS.mcpAnswerUser,
    async (event, req) => {
      const options = remoteQuestionOptions(event);
      return (await respondOnDaemon(event, options, req.requestId, req.answers))
        ? { accepted: true }
        : answerChatQuestionFromRenderer(req.requestId, req.answers, options);
    },
  );

  registerIpcHandler<[McpDismissUserRequest], void>(
    IPC_CHANNELS.mcpDismissUser,
    async (event, req) => {
      const options = remoteQuestionOptions(event);
      if (await respondOnDaemon(event, options, req.requestId)) return;
      return dismissChatQuestionFromRenderer(req.requestId, options);
    },
  );

  // A plan-exit decision settles in memory in the same tick as its check:
  // keep these handlers free of any await before the settle.
  registerIpcHandler<[PlanExitApproveRequest], void>(
    IPC_CHANNELS.planExitApprove,
    (event, req) => {
      captureRemotePairingGuard(event);
      approvePlanExit(req.requestId);
    },
  );

  registerIpcHandler<[PlanExitDenyRequest], void>(
    IPC_CHANNELS.planExitDeny,
    (event, req) => {
      captureRemotePairingGuard(event);
      denyPlanExit(req.requestId);
    },
  );

  registerIpcHandler<[PlanModeToggleRequest], void>(
    IPC_CHANNELS.planModeToggle,
    async (_event, req) => {
      assertWritableScope(req.projectId);
      await updateChatSettingsThroughCore(req, { planMode: req.enabled });
    },
  );

  // Changing the mode in a chat changes only that chat. The one default
  // permission mode new chats start in is set in Settings, Permissions
  // (2026-11-23); the in-chat write-back that made a chat's mode the
  // surface default (CAN-3055) is retired.
  setApprovalModeSetter(async (req, options) => {
    const liveMode = getLiveApprovalMode(
      req.projectId,
      req.worktreeId,
      req.chatId,
    );
    const pendingMode = getPendingApprovalMode(
      req.projectId,
      req.worktreeId,
      req.chatId,
    );
    // Classify downgrade vs escalation solely from trusted live state here
    // (never caller-supplied `req.previousMode`). Without a live entry, take
    // the serialized durable-first path below and inspect saved state there.
    const currentAuthorityMode = liveMode;
    const restrictsCurrentAuthority =
      currentAuthorityMode !== undefined &&
      isApprovalModeDowngrade(currentAuthorityMode, req.mode);
    const widensCurrentAuthority =
      currentAuthorityMode !== undefined &&
      isApprovalModeDowngrade(req.mode, currentAuthorityMode);
    const cancelsPendingEscalation =
      pendingMode !== undefined &&
      isApprovalModeDowngrade(pendingMode, req.mode);
    // Ask is the narrowest mode, so a chat with no live entry (a terminal
    // restored with its saved mode holds none) is restricted at once too,
    // never only after its canonical save (CAN-9909).
    const isDowngrade =
      (currentAuthorityMode === undefined && req.mode === 'ask') ||
      (currentAuthorityMode !== undefined &&
        (restrictsCurrentAuthority ||
          (cancelsPendingEscalation && !widensCurrentAuthority)));
    const transitionGeneration = beginApprovalModeTransition(
      req.projectId,
      req.worktreeId,
      req.chatId,
      req.mode,
    );

    if (isDowngrade) {
      // Revocation must not wait behind transcript copying or another durable
      // approval operation. Restrict the live registry and active runtimes
      // first, then reserve the serialization slot while those updates settle
      // and the canonical write commits. Failed persistence remains fail-closed
      // in memory and in every runtime we could reach.
      setLiveApprovalMode(req.projectId, req.worktreeId, req.chatId, req.mode);
      const session = approvalModeHandle(
        req.projectId,
        req.worktreeId,
        req.chatId,
      );
      const revokesFullAccess =
        req.mode !== 'full-access' &&
        (liveMode === 'full-access' || pendingMode === 'full-access');
      const runtimeUpdates = Promise.allSettled([
        session
          ? revokesFullAccess
            ? // Delegates follow the live approval mode without this session.
              destroySession(req.projectId, req.worktreeId, req.chatId, {
                retainDelegations: true,
              })
            : session.setApprovalMode(req.mode)
          : Promise.resolve(),
        Promise.resolve().then(() =>
          updateQueuedHookChatApprovalMode({
            projectId: req.projectId,
            worktreeId: req.worktreeId,
            chatId: req.chatId,
            mode: req.mode,
          }),
        ),
        getClaudeTerminalSessionService().setApprovalMode(
          req.projectId,
          req.worktreeId,
          req.chatId,
          req.mode,
        ),
      ]);
      return withApprovalModeOperation(
        req.projectId,
        req.worktreeId,
        req.chatId,
        async () => {
          try {
            const settledRuntimeUpdates = await runtimeUpdates;
            // A failed commit rejects the handler with live and runtimes
            // already restricted; a restart restores the saved, wider mode.
            // Accepted (CAN-4469 O6): the user was told the change failed.
            await commitCanonicalApprovalMode(
              req.projectId,
              req.worktreeId,
              req.chatId,
              req.mode,
            );
            if (session && !isCoworkWorkspace(req.projectId)) {
              markSessionForNextTurnRecreation(
                req.projectId,
                req.worktreeId,
                req.chatId,
                'approval',
              );
            }
            const failedRuntimeUpdate = settledRuntimeUpdates.find(
              (result): result is PromiseRejectedResult =>
                result.status === 'rejected',
            );
            if (failedRuntimeUpdate) {
              if (failedRuntimeUpdate.reason instanceof Error) {
                throw failedRuntimeUpdate.reason;
              }
              const normalizedError = new Error(
                String(failedRuntimeUpdate.reason),
              );
              Object.defineProperty(normalizedError, 'cause', {
                value: failedRuntimeUpdate.reason,
                enumerable: false,
              });
              throw normalizedError;
            }
          } finally {
            endApprovalModeTransition(
              req.projectId,
              req.worktreeId,
              req.chatId,
              transitionGeneration,
            );
          }
        },
      );
    }

    return withApprovalModeOperation(
      req.projectId,
      req.worktreeId,
      req.chatId,
      async () => {
        if (
          !isApprovalModeTransitionCurrent(
            req.projectId,
            req.worktreeId,
            req.chatId,
            transitionGeneration,
          )
        ) {
          options?.onAbandoned?.();
          return;
        }
        let serializedPreviousMode: ApprovalMode | undefined =
          getLiveApprovalMode(req.projectId, req.worktreeId, req.chatId);
        if (serializedPreviousMode === undefined) {
          // A failed read stays undefined, so unknown authority fails closed
          // on rollback.
          const persistedMode = (
            await readCanonicalChatTab(
              req.projectId,
              req.worktreeId,
              req.chatId,
            )
          )?.approvalMode;
          if (persistedMode !== undefined && isApprovalMode(persistedMode)) {
            serializedPreviousMode = persistedMode;
          }
        }
        options?.onPreviousMode?.(serializedPreviousMode);
        if (
          !isApprovalModeTransitionCurrent(
            req.projectId,
            req.worktreeId,
            req.chatId,
            transitionGeneration,
          )
        ) {
          options?.onAbandoned?.();
          return;
        }
        const isEscalation =
          serializedPreviousMode === undefined
            ? req.mode !== 'ask'
            : isApprovalModeDowngrade(req.mode, serializedPreviousMode);
        // A remote controller unpaired while this request waited must not
        // widen this machine's mode: re-run its pairing check right before a
        // more permissive mode is saved or applied (CAN-9909).
        const pairingRevoked = (): boolean =>
          isEscalation &&
          options?.commitGuard !== undefined &&
          !options.commitGuard();
        if (pairingRevoked()) {
          options?.onAbandoned?.();
          return;
        }

        // A narrowing from the saved mode (no live entry, so it was not handled
        // above) restricts this machine and the chat's terminal before the
        // canonical save, so a stalled or failed save never leaves the wider
        // saved mode running (CAN-9909).
        if (
          !isEscalation &&
          serializedPreviousMode !== undefined &&
          serializedPreviousMode !== req.mode
        ) {
          setLiveApprovalMode(
            req.projectId,
            req.worktreeId,
            req.chatId,
            req.mode,
          );
          await getClaudeTerminalSessionService().setApprovalMode(
            req.projectId,
            req.worktreeId,
            req.chatId,
            req.mode,
          );
        }
        // A more permissive mode must be durable before any live process can use
        // it. Restrictive transitions are handled above before entering the
        // durable-operation queue.
        await commitCanonicalApprovalMode(
          req.projectId,
          req.worktreeId,
          req.chatId,
          req.mode,
        );
        // A newer transition that overtook this one while it saved runs after
        // this slot, so restoring the saved mode here never overwrites a newer
        // request's save: an overtaken escalation must not leave the wider mode
        // saved, even when the newer request never commits (CAN-9909).
        const restoreSavedModeAfterOvertaken = async (): Promise<void> => {
          options?.onAbandoned?.();
          if (!isEscalation) return;
          const savedMode = serializedPreviousMode ?? 'ask';
          await commitCanonicalApprovalMode(
            req.projectId,
            req.worktreeId,
            req.chatId,
            clampToLiveApprovalMode(
              req.projectId,
              req.worktreeId,
              req.chatId,
              savedMode,
            ) ?? savedMode,
          );
        };
        const session = approvalModeHandle(
          req.projectId,
          req.worktreeId,
          req.chatId,
        );
        let sessionModeUpdated = false;
        const reapplyCurrentRestriction = async (): Promise<void> => {
          if (!session) return;
          const currentRestriction = clampToLiveApprovalMode(
            req.projectId,
            req.worktreeId,
            req.chatId,
            getPendingApprovalMode(req.projectId, req.worktreeId, req.chatId),
          );
          if (currentRestriction === undefined) return;
          if (
            req.mode === 'full-access' &&
            currentRestriction !== 'full-access'
          ) {
            await destroySession(req.projectId, req.worktreeId, req.chatId, {
              retainDelegations: true,
            });
            return;
          }
          await session.setApprovalMode(currentRestriction);
        };
        try {
          // Revoked after the save: the catch below restores every owner
          // to the previous mode, as for any failed escalation.
          if (pairingRevoked()) {
            options?.onAbandoned?.();
            throw new Error(
              'Remote pairing ended before the approval mode change applied',
            );
          }
          if (session) {
            if (
              !isApprovalModeTransitionCurrent(
                req.projectId,
                req.worktreeId,
                req.chatId,
                transitionGeneration,
              )
            ) {
              await restoreSavedModeAfterOvertaken();
              return;
            }
            if (
              req.mode !== 'full-access' &&
              serializedPreviousMode === 'full-access'
            ) {
              await destroySession(req.projectId, req.worktreeId, req.chatId, {
                retainDelegations: true,
              });
            } else {
              // A live run queues the change on its worker: the pairing check
              // runs again where it applies, so it never widens after unpairing.
              await session.setApprovalMode(req.mode, () => !pairingRevoked());
              sessionModeUpdated = true;
            }
          }
          if (
            !isApprovalModeTransitionCurrent(
              req.projectId,
              req.worktreeId,
              req.chatId,
              transitionGeneration,
            )
          ) {
            if (sessionModeUpdated) {
              await reapplyCurrentRestriction();
            }
            await restoreSavedModeAfterOvertaken();
            return;
          }
          if (pairingRevoked()) {
            options?.onAbandoned?.();
            throw new Error(
              'Remote pairing ended before the approval mode change applied',
            );
          }
          updateQueuedHookChatApprovalMode({
            projectId: req.projectId,
            worktreeId: req.worktreeId,
            chatId: req.chatId,
            mode: req.mode,
          });
          setLiveApprovalMode(
            req.projectId,
            req.worktreeId,
            req.chatId,
            req.mode,
          );
          await getClaudeTerminalSessionService().setApprovalMode(
            req.projectId,
            req.worktreeId,
            req.chatId,
            req.mode,
          );
        } catch (error) {
          if (
            !isApprovalModeTransitionCurrent(
              req.projectId,
              req.worktreeId,
              req.chatId,
              transitionGeneration,
            )
          ) {
            try {
              await reapplyCurrentRestriction();
            } finally {
              // Overtaken and failed (also when the pairing ended): the wider
              // mode saved above must not stay saved (CAN-9909).
              await restoreSavedModeAfterOvertaken().catch(() => undefined);
            }
            throw error;
          }
          if (isEscalation) {
            const targetRollbackMode = serializedPreviousMode ?? 'ask';
            const rollbackMode =
              clampToLiveApprovalMode(
                req.projectId,
                req.worktreeId,
                req.chatId,
                targetRollbackMode,
              ) ?? targetRollbackMode;
            try {
              updateQueuedHookChatApprovalMode({
                projectId: req.projectId,
                worktreeId: req.worktreeId,
                chatId: req.chatId,
                mode: rollbackMode,
              });
            } catch {
              // Continue restoring the remaining approval-mode owners.
            }
            setLiveApprovalMode(
              req.projectId,
              req.worktreeId,
              req.chatId,
              rollbackMode,
            );
            // A failed rollback commit leaves the saved tab escalated, and a
            // restart restores that mode. Accepted (CAN-4469 O6): the handler
            // still rejects below, so the user is told the change failed.
            await Promise.allSettled([
              ...(session && sessionModeUpdated
                ? [session.setApprovalMode(rollbackMode)]
                : []),
              getClaudeTerminalSessionService().setApprovalMode(
                req.projectId,
                req.worktreeId,
                req.chatId,
                rollbackMode,
              ),
              commitCanonicalApprovalMode(
                req.projectId,
                req.worktreeId,
                req.chatId,
                rollbackMode,
              ),
            ]);
          }
          throw error;
        }
        if (
          !isApprovalModeTransitionCurrent(
            req.projectId,
            req.worktreeId,
            req.chatId,
            transitionGeneration,
          )
        ) {
          if (sessionModeUpdated) {
            await reapplyCurrentRestriction();
          }
          return;
        }
        // Canonical and runtime owners now agree, and this transition still
        // owns authority, and the try/catch holding the escalation rollback has
        // exited — no rollback path remains reachable. That is what makes this
        // the one safe place to let a widened mode act on a prompt already on
        // screen (CAN-3083): the setter itself must stay inert, because two of
        // its callers restore the previous mode when applying it fails, and an
        // auto-approval taken inside the setter would have granted authority
        // the system then concluded it could not grant — after the tool ran.
        //
        // Guarded so it can never throw out of `approvals.setMode`: a rejection
        // would make the renderer skip `applyRendererMode` and desync the UI
        // from a mode that *is* canonical. The fallback on failure is "the card
        // stays up", which is the safe state.
        if (isEscalation) {
          await reevaluatePendingApprovalsForChat(
            req.projectId,
            req.worktreeId,
            req.chatId,
            req.mode,
            // Every runtime owner above has already had `setMode(req.mode)`
            // applied, so the handles can no longer see what the chat was in
            // before. Carry it, or the `previousMode` on the event and on the
            // transcript block can never be populated.
            serializedPreviousMode,
          ).catch(() => undefined);
        }
        if (!session) {
          return;
        }
        if (!isCoworkWorkspace(req.projectId)) {
          markSessionForNextTurnRecreation(
            req.projectId,
            req.worktreeId,
            req.chatId,
            'approval',
          );
        }
        endApprovalModeTransition(
          req.projectId,
          req.worktreeId,
          req.chatId,
          transitionGeneration,
        );
      },
    ).finally(() => {
      endApprovalModeTransition(
        req.projectId,
        req.worktreeId,
        req.chatId,
        transitionGeneration,
      );
    });
  });

  registerIpcHandler<[CodexFastModeToggleRequest], void>(
    IPC_CHANNELS.chatCodexFastModeToggle,
    async (_event, req) => {
      assertWritableScope(req.projectId);
      validateId(req.projectId, 'projectId');
      validateId(req.worktreeId, 'worktreeId');
      validateId(req.chatId, 'chatId');
      if (typeof req.enabled !== 'boolean') {
        throw new Error('Codex fast mode enabled must be a boolean');
      }
      if (req.speed !== undefined && !isCodexSpeed(req.speed)) {
        throw new Error('Codex speed is unsupported');
      }
      const speed = req.speed ?? codexSpeedFromFastMode(req.enabled);
      if (req.enabled !== codexSpeedFastMode(speed)) {
        throw new Error('Codex fast mode enabled contradicts the speed');
      }
      await updateChatSettingsThroughCore(req, {
        modelConfig: { speed, fastMode: codexSpeedFastMode(speed) },
      });
    },
  );

  registerIpcHandler<[ThinkingLevelToggleRequest], void>(
    IPC_CHANNELS.thinkingLevelToggle,
    async (event, req) => {
      assertWritableScope(req.projectId);
      await updateChatSettingsThroughCore(
        req,
        {
          modelConfig: { thinkingLevel: req.level },
        },
        event && remoteBridgeCommitGuard(event.sender),
        event && remoteBridgeHasLegacyEffort(event.sender),
      );
    },
  );

  registerIpcHandler<[ModelChangeRequest], boolean>(
    IPC_CHANNELS.chatModelChange,
    async (event, req) => {
      const canCommit = remoteBridgeCommitGuard(event.sender);
      return changeChatModel(req, getWindow, {
        remote: resolveRemoteBridgeSender(event.sender) !== null,
        oneWindow: remoteBridgeIsOneWindow(event.sender),
        legacyCodexEffort: remoteBridgeHasLegacyEffort(event.sender),
        ...(canCommit === undefined ? {} : { canCommit }),
      });
    },
  );

  registerIpcHandler<
    [ChatUpdatePluginsRequest],
    Promise<ChatUpdatePluginsResponse>
  >(IPC_CHANNELS.chatUpdatePlugins, async (_event, req) => {
    assertWritableScope(req.projectId);
    validateId(req.projectId, 'projectId');
    validateId(req.worktreeId, 'worktreeId');
    validateId(req.chatId, 'chatId');
    // CAN-9199 B2-B: under the daemon route the daemon commits and applies
    // the change; main's body (Codex thread, deferred tools) is interim,
    // before the chat-row flip only.
    return (
      (await updateDaemonChatPlugins(req)) ??
      applyChatPluginSelectionsUpdate(req)
    );
  });

  registerIpcHandler<
    [DeferredToolsReloadCancelRequest],
    Promise<DeferredToolsReloadAck>
  >(IPC_CHANNELS.chatDeferredToolsReloadCancel, async (_event, req) => {
    assertWritableScope(req.scope.projectId);
    validateId(req.scope.projectId, 'projectId');
    validateId(req.scope.worktreeId, 'worktreeId');
    validateId(req.scope.chatId, 'chatId');
    return getDaemonDeferredToolsRoute().reloadCancel({
      recipient: {
        workspaceId: req.scope.projectId,
        worktreeId: req.scope.worktreeId,
        chatId: req.scope.chatId,
      },
      toolCallId: req.toolCallId,
      requestId: req.requestId,
      ...(req.reason !== undefined ? { reason: req.reason } : {}),
    });
  });
}
