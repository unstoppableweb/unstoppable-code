import { leftoverHarnessOf } from '@canopy/agent-transcript/lib/leftover-harness';
import {
  modelDefaultsScope,
  readModelDefaults,
} from '@canopy/core-runtime/node/preferences/domain';
import {
  HANDOVER_CHANGED_MESSAGE,
  terminalHandoverOf,
} from '../services/terminal-handovers';
import { settleLeftAgentSends } from '../services/unconfirmed-agent-sends';
import { codexPersistentPromptText } from '@canopy/protocol/remote-control';
import { isCodexPersistentSendRoute } from '../lib/codex-persistent-route';
import {
  admitCodexPersistentPrompt,
  isPersistentComposerPrompt,
  persistentPromptProof,
} from '../model-routing/codex-persistent-prompt';
import { PersistentSettingsRefusal } from '../model-routing/codex-persistent-settings';
import {
  hasPersistentEffort,
  LegacyEffortRefusal,
  LEGACY_PERSISTENT_EFFORT_REFUSAL,
} from '../remote-control/host/persistent-effort-compatibility';
import { classifyError } from '@canopy/protocol/app-errors/classification';
import { assertNotLegacyPipelineEditorScope } from '../lib/legacy-pipeline-editor-scope';
import { subscribeCanopyCloudAccountChanges } from '../lib/canopy-cloud-account-store';
import { hasLiveClaudeTerminalTurn } from '../lib/terminal-driven-chat';
import { AgentModelSelectionError } from '@canopy/execution-engine/lib/agent-model-selection';
import {
  assertAgentModelAdmission,
  pinInheritingAgentToDestination,
} from '../agents/agent-default-model';
import { assertCoworkChatRootPresent } from '../lib/cowork-folder-guard';
import { DELEGATION_NOTICE_KIND } from '@canopy/agent-actions';
import {
  resolveChatModelChangeHarness,
  supportsChatHarnessChoice,
} from '@canopy/desktop-shared/lib/chat-model-selection';
import { isOpenCodeRuntimeAvailable } from '../opencode/runtime-availability';
import { assertOpenCodeSelectionAvailable } from '../opencode/selection';
import { isCopilotModel } from '@canopy/execution-engine/lib/copilot-models';
import { assertCopilotModelAvailable } from '../copilot/connection';
import { isCopilotRuntimeAvailable } from '../copilot/runtime-availability';
import {
  assertCopilotServiceTakesSends,
  copilotSendRefusal,
} from '../copilot/service-refusal';
import { copilotServiceRefusal } from '@canopy/desktop-shared/lib/copilot-vault-refusals';
import { TurnAuthPreflightBlockedError } from '../lib/auth-preflight-error';
import {
  findWorkerRoot,
  TurnWorkerUnavailableError,
} from '../agent-runs/turn-runs';
import { requestAppAdvisorPresentation } from '../app-advisor/advisor-presentation';
import { randomUUID } from 'node:crypto';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { sendFailureFacts } from '../lib/send-failure';
import { isModelBlockedByStoredPolicy } from '../lib/model-policy-state';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import type { BrowserWindow, IpcMainInvokeEvent } from 'electron';
import { markLocalPersonBotMessage } from '../bots/memory-session';
import { resolvePresentationSource } from '@canopy/desktop-shared/node/lib/presentation-state';
import { BRAND } from '@canopy/brand/current';
import { registerIpcHandler } from './register';
import { notSentToDevice } from './stopped-send-answer';
import { noteChatDriver } from '../remote-control/host/chat-drivers';
import {
  isRemoteBridgeSender,
  listGoneRemoteBridgeIds,
  remoteBridgeCommitGuard,
  remoteBridgeHasLegacyEffort,
  remoteBridgeHoldOwner,
  remoteBridgeIsFullControl,
  remoteBridgeIsOneWindow,
  remoteBridgeReadsSendRefusal,
  resolveRemoteBridgeSender,
} from '../remote-control/host/bridge-window';
import { remoteBridgeOfCaller } from '../canopy-runtime/desktop-ipc-caller';
import {
  pairedTaskOpen,
  PairedChatRefusedError,
} from '../remote-control/host/paired-chat-access';
import { readQueueFor } from '../remote-control/host/paired-chat-queue';
import { remoteBridgeSenderLabel } from '../remote-control/host/remote-sender-label';
import { remoteBridgeRemovalCheck } from '../remote-control/host/removal-authorization';
import { parseAgentRouteModelId } from '@canopy/protocol/agents';
import {
  chatTabHasStarted,
  REMOTE_SEND_PROVIDER_REFUSAL,
  REMOTE_SEND_READ_REFUSAL,
} from '../lib/remote-chat-settings';
import type { WindowAccessors } from './index';
import {
  IPC_CHANNELS,
  APP_ADVISOR_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  PIPELINE_EDITOR_PROJECT_ID,
  PIPELINE_EDITOR_WORKTREE_ID,
  isPipelineEditorTurnTarget,
  STANDALONE_CHAT_PROJECT_ID,
  getExecutionHarnessForModel,
  getModelDisplayName,
  getModelSource,
  isInheritingAgentModel,
  canSwitchProviderInPlace,
  getProviderForChatModel,
  getProviderForModel,
  inferLegacyExecutionHarness,
  isAgentModel,
  isTerminalBackedInterfaceMode,
  normalizeThinkingForProvider,
  resolveProviderModelConfig,
  resolveKnownModel,
  requireProviderForModel,
  type AgentModelConfig,
  type ChatTabSettingsPatch,
  type AgentProviderType,
  type ApprovalMode,
  type ChatActiveSessions,
  type ChatInterfaceMode,
  type ChatModel,
} from '@canopy/desktop-shared/types';
import { buildModelConfigInput } from '@canopy/desktop-shared/node/lib/model-config-input';
import {
  applyAgentSessionCodexSpeed,
  codexSpeedFastMode,
  codexSpeedFromFastMode,
  CodexSpeedUnsupportedError,
  isCodexSpeed,
} from '@canopy/execution-engine/lib/codex-speed';
import type {
  CancelQueuedHookChatRequest,
  CancelQueuedHookChatResponse,
  ChatSendMessageRequest,
  WindowChatSendRequest,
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
  PlanModeToggleRequest,
  PlanFileInstructionPurpose,
  PreparePlanFileSystemInstructionRequest,
  PreparePlanFileSystemInstructionResponse,
  ThinkingLevelToggleRequest,
  TransientRetryStateSnapshotEntry,
  ModelChangeRequest,
  DeferredToolsReloadCancelRequest,
  DeferredToolsReloadAck,
} from '@canopy/desktop-shared/types';
import { resolveWorktreeCwd } from '../lib/resolve-worktree';
import { describeTurnAuthRefusal } from '../lib/auth-preflight';
import { assertInstructionsSaved } from '../lib/instruction-saves';
import {
  assertSendableFileNames,
  assertSendableNamesAsReceived,
  MessageRefusedBeforeSaveError,
} from '../lib/message-refusal';
import { isModelGatewayRefusal } from '../lib/model-gateway-refusal';
import {
  backgroundServiceRefusalMessage,
  currentSecurityPolicy,
  assertBackgroundServiceReachable,
  isBackgroundServiceDown,
  isRefusedBeforeSave,
} from '../agent-runs/background-service-refusal';
import { clearUsageLimitedChat } from '../lib/usage-limited-chats-registry';
import { isCoworkWorkspace } from '../lib/workspace-registry';
import { checkModelGatewayRoute } from '../lib/model-gateway-state';
import { isCursorRuntimeAvailable } from '../cursor/runtime-availability';
import { validateId, validateOptionalRepoId } from '../lib/validation';
import {
  getSession,
  buildSessionKey,
  destroySession,
  markSessionForNextTurnRecreation,
  getSessionSelectedModel,
  getSessionProviderType,
  updateSessionModel,
} from '@canopy/core-runtime/node/agent/session';
import {
  isProviderChangeAllowed,
  sessionHasActiveTurnOrNativeWork,
  updateSessionTurnSettingsModel,
  getContextUsageForSession,
} from '@canopy/desktop-shared/node/agent/session/session-manager';
import { generateHandoffSummary } from '@canopy/desktop-shared/node/agent/session/utils';
import {
  handoffModelUnavailableResponse,
  HandoffModelUnavailableError,
  resolveHandoffSummaryModel,
} from '@canopy/desktop-shared/node/agent/handoff-summary-model';
import {
  captureSessionWorkOwner,
  resolveAiCreditsScopeOwner,
  resolveInvocationWorkOwner,
  resolveSessionWorkOwner,
} from '../agents/work-owner';
import { routeChatHandoffSummaryToDaemon } from '../lib/daemon-chat-handoff-summary-route';
import { resolveSendModelPin } from '../agents/agent-default-model';
import { forkCodexThreadIntoChat } from '../canopy-runtime/daemon-codex-thread-fork-route';
import {
  answerChatQuestionFromRenderer,
  dismissChatQuestionFromRenderer,
  trackSettledChatQuestions,
} from '../chat-questions/respond';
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
  ChatSettingsCommitPort,
  CoreChatModelChange,
  CoreChatSettingsTarget,
} from '../canopy-runtime/core-chat-command-adapter';
import {
  createCoreChatSettingsHost,
  isModelChangeSuperseded,
  repairLiveModel,
} from '../services/chat-settings-host';
import {
  chatTurnApprovalRevision,
  chatTurnPolicyTierRevision,
} from '../agent-runs/turn-approval-revision';
import {
  endDaemonSendWaits,
  isDaemonSendStopped,
  routeChatSendToDaemon,
  stopDaemonLaunchedTurn,
  mainHostedFollowUp,
} from '../canopy-runtime/daemon-chat-send-launch';
import { scheduleDaemonChatTitle } from '../canopy-runtime/daemon-chat-initial-title';
import { resolveChatTurnCancelRoute } from '../canopy-runtime/core-chat-turn-adapter';
import {
  isMainPromptStarting,
  noteMainPromptStop,
} from '../services/main-prompt-stop-watch';
import {
  chatStateConstructionRefusal,
  isChatStateConstructionAdmitted,
} from '../services/chat-state-construction-gate';
import {
  forgetMainHostedStops,
  isMainHostedPromptSent,
  hasMainHostedStopRetry,
  retryMainHostedNotice,
  pendingMainHostedTurn,
  runningMainHostedTurn,
  unsentMainHostedPrompt,
} from '../canopy-runtime/daemon-chat-provider-event-route';
import {
  isPairedSendPending,
  stopPendingPairedSends,
} from '../canopy-runtime/agent-chat-send-attempt';
import { answerStopInTime } from '../canopy-runtime/main-hosted-stop-answer';
import { savedSendRefusal } from '../canopy-runtime/saved-send-refusal';
import {
  checkWindowSend,
  withWindowSend,
} from '../canopy-runtime/window-send-admission';
import {
  isServiceBusy,
  readRepeatingWhileBusy,
  SERVICE_BUSY_SEND_MESSAGE,
} from '../canopy-runtime/service-overload-repeat';
import {
  arrivingSends,
  whileSendArrives,
} from '../canopy-runtime/arriving-sends';
import { inSendOrder, sendPlaceOf } from '../canopy-runtime/chat-send-order';
import { offeredMainHostedTurn } from '../canopy-runtime/main-hosted-waiting-sends';
import { waitsForDesktopApp } from '../canopy-runtime/daemon-chat-live-turns-support';
import { isCreditHeldPressRefusal } from '@canopy/desktop-shared/lib/ai-credits-funding';
import { isMainHostedSendQueued } from '../canopy-runtime/daemon-chat-main-hosted-bridge';
import {
  beginComposerPress,
  type LocalComposerPress,
} from '../canopy-runtime/local-composer-press';
import { trackChatCommand } from '../canopy-runtime/chat-commands-in-flight';
import { errorFacts } from '../canopy-runtime/daemon-chat-main-hosted-offer-wire';
import { isChatTabFieldRead } from '../canopy-runtime/daemon-chat-tab-fields';
import {
  resolveChatMessagingRoute,
  resolveChatSendRoute,
} from '../canopy-runtime/daemon-chat-messaging-route';
import {
  setRemoteChatBotSender,
  setRemoteChatSendModelPreparer,
} from '../canopy-runtime/remote-chat-command-send';
import {
  oneWindowSkipsDaemonStop,
  remoteStopCaller,
} from '../canopy-runtime/remote-chat-stop';
import {
  answerPairedSend,
  countPairedPress,
} from '../canopy-runtime/paired-send-answer';
import {
  createDaemonHostChatSend,
  takesStoredInstructions,
} from '../canopy-runtime/daemon-host-chat-send';
import {
  createDaemonAutomationRunSend,
  setDaemonAutomationRunSend,
} from '../canopy-runtime/daemon-automation-run-send';
import { approvalModeHandle } from '../agent-runs/turn-control-worker';
import type {
  ChatSettingsHostDependencies,
  ChatSettingsLiveEffects,
} from '../services/chat-settings-host';
import {
  CoreChatLifecycleResultSchema,
  CoreChatUpdateParamsSchema,
  type CanopyCallerDescriptor,
  type VoiceBridgeIdentity,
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
} from '@canopy/desktop-shared/types';

import { readPreferencesFile } from './preferences';
import {
  findModelHarnessAssignmentsRefusal,
  freshPinAwaitsAssignments,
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
import { isRecord } from '@canopy/desktop-shared/node/lib/chat-turn-audit';
import { sendToWindow } from '../lib/window-send';
import { getExecutionObservabilityIngest } from '../observability/ingest';
import {
  dispatchLocalWorktreeChatMessage,
  prepareMainHostedDispatch,
  stopMainHostedSend,
  assertWatcherDeliveryIngress,
  setDaemonHostChatSend,
  setSendModelPreparer,
  setWorktreeChatWindowAccessor,
  setSpecialNativeChatDispatcher,
  waitsForOffer,
} from '../services/chat-service';
import { takeStatedBilling } from '../services/main-hosted-billing';
import {
  assertOrdinaryEffort,
  onSavedHarness,
} from '../services/main-hosted-send-checks';
import { getStoppedTurnResumeService } from '@canopy/core-runtime/node/chat/state/services/stopped-turn-resume-service';
import {
  keepHostedResume,
  offerHostedResume,
  offerKeptResume,
  resumableHostedTurn,
  resumeHostedTurn,
} from '../services/stopped-hosted-turn';
import { getChatQueueService } from '../services/chat-queue-service';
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
import {
  createElectronChatModelChangeOwnerHost,
  registerChatModelChangePublishGuard,
} from '../canopy-runtime/chat-model-change-owner-responder';
import { getDaemonDeferredToolsRoute } from '../canopy-runtime/daemon-deferred-tools-route';
import { getChatStateCommandPort } from './chat-state';
import { resetDaemonChatToPoint } from '../canopy-runtime/daemon-chat-lifecycle-instructions-route';
import { recordedChatInterest } from './chat-interest-registry';
import {
  assertNotSplitLocked,
  SplitLockError,
} from '../services/split-lock-service';
import { BotDeviceSendRefusedError } from '../app-advisor/bot-device-send';
import { dispatchAppAdvisorChatMessage } from '../app-advisor/chat-service';
import {
  BotStillReplyingError,
  isHostedBotAgentDelivery,
  isHostedBotDecisionDelivery,
} from '../app-advisor/hosted-bot-turn';

import {
  inWorkflowSendOrder,
  prepareWorkflowAssistantSend,
  stopPreparingWorkflowSend,
} from '../pipeline-editor/daemon-send';
import { hostedWorkflowTitles } from '../pipeline-editor/workflow-chat-sends';
import { WorkflowChatSendRefusedError } from '../pipeline-editor/workflow-send-refusal';
import {
  endUnsentStop,
  notingUnsentStop,
  unsentStopOf,
} from '../canopy-runtime/unsent-stops';
import {
  heldSendAnswer,
  holdRecoveredSend,
} from '../canopy-runtime/stopped-send-ends';
import {
  isStoppedSendRequest,
  STOPPED_SEND_PENDING_NOTICE,
  type StoppedSendRequest,
} from '@canopy/desktop-shared/types';
import {
  saveStoppedSend,
  saveStoppedSendInTime,
  StoppedSendOwnerAwayError,
  stoppedSendSaving,
} from '../services/stopped-send';
import { readMessageOwner } from '../lib/message-owner';
import { resetChatToPoint } from '../lib/chat-reset-to-point';
import { assertWritableScope } from '../lib/read-only-scope';
import { assertChatScopeAcceptsTurns } from '../lib/retired-chat-scope-guard';
import { endSignInHoldForStop } from '../lib/chat-sign-in-hold-stop';
import { limitedDaemonStop } from '../lib/chat-stop-limit';
import { hasChatTurnToStop } from '../lib/chat-turn-stop';
import { hasStoppableWake } from '../lib/hosted-wake-turn';
import {
  cancelTransientRetryForChat,
  hasActiveTransientRetryForChat,
  holdTransientRetryForPairedSend,
} from '../lib/transient-error-retry-service';
import {
  assertDaemonOwesNothing,
  persistentEffortRefusal,
  withOnlyStoredSession,
  withStoredSendSettings,
} from '../lib/stored-send-settings';
import {
  atStage,
  deviceRefusalWords,
  isUnreadRefusal,
  refusalFor,
  saysServiceBusy,
} from '../lib/chat-send-refusals';
import { buildPlanFileSystemInstruction } from '../lib/plan-system-instructions';
import { deferredToolsReloadCoordinator } from '../deferred-tools/reload-coordinator';
import {
  hasQueuedHookChat,
  holdQueuedHookChatForApproval,
  updateQueuedHookChatApprovalMode,
  updateQueuedHookChatModel,
  updateQueuedHookChatCodexFastMode,
  updateQueuedHookChatPlanMode,
  updateQueuedHookChatThinkingLevel,
} from '../lib/hook-chat';
import {
  cancelQueuedHookChatInDaemon,
  forceQueuedHookChatInDaemon,
  setQueuedHookChatInterfaceModeInDaemon,
} from '../canopy-runtime/daemon-hook-queue-chat-controls-route';
import { buildStandaloneChatLinkTarget } from '../lib/standalone-link-target';
import { CHAT_UNIT_LABEL } from '@canopy/protocol/ui-labels';
import { startObservedHelperTask } from '../lib/helper-observed-task';
import { getStructuredHelperQueryErrorUsage } from '@canopy/desktop-shared/lib/structured-helper-query';
import { getClaudeTerminalSessionService } from '../integration/claude-terminal-session-service';
import { assertUntrustedChatInput } from '../agent-messaging/untrusted-input';
import {
  assertLiveShareQuoteAvailable,
  carriesLiveShareQuote,
} from '../live-share/quote-attachment';
import { WatcherDeliveryHeldError } from '../services/active-chat-input';
import { isApprovalMode } from '@canopy/desktop-shared/lib/approval-engine';
import { isUsageInitiationSource } from '@canopy/desktop-shared/lib/turn-utils';
import {
  namedModelTurnProvider,
  scheduleChatSummary,
} from '../lib/worktree-chat-turn';
import {
  readLegacyIncompatibleEffort,
  withMainHostedChatReads,
} from '../lib/chat-tabs-reader';
import { resolveChatTurnApprovalAuthority } from '../lib/chat-turn-approval-authority';
import { latchFirstTaskSubmitted } from '../notifications/campaigns/activation-signals';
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
import { getWorkspaceContextService } from '../lib/workspace-context-service';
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

const LOCAL_DESKTOP_CHAT_CALLER = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'desktop-main-chat',
  authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
  interfaceKind: 'desktop' as const,
  grants: ['core.chat.write' as const],
};

function canonicalChatPort(
  dispatcher: DesktopCanopyRuntimeAccessors['dispatcher'],
): Parameters<typeof createChatCommandDispatchOptions>[0] | undefined {
  return getAdmittedChatStateService() ?? dispatcher.daemonChatStatePort;
}

export const chatStatePortMissing = (): boolean =>
  !isChatStateConstructionAdmitted() &&
  !chatCommandRuntime?.dispatcher.daemonChatStatePort;

export function dispatchCanonicalChatCommand(
  request: ChatCommandRequest,
  executionOptions?: ChatCommandExecutionOptions,
  throughSettingsHost = false,
  daemonHooks?: {
    readonly publishGuardId?: string;
    readonly onDaemonRouted?: () => void;
  },
): Promise<ChatCommandResult> {
  if (chatStatePortMissing())
    return Promise.reject(canopyCapabilityUnavailableError());
  if (!chatCommandRuntime) {
    const state = getChatStateService();
    return executionOptions
      ? state.command(request, executionOptions)
      : state.command(request);
  }
  const port =
    canonicalChatPort(chatCommandRuntime.dispatcher) ?? getChatStateService();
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
  const port = canonicalChatPort(chatCommandRuntime.dispatcher);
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
const modelChangeLocks = new Map<string, Promise<void>>();

const PLAN_FILE_INSTRUCTION_PURPOSES: ReadonlySet<unknown> =
  new Set<PlanFileInstructionPurpose>(['authored-plan', 'active-plan']);
type NormalizedModelSettings = {
  thinkingLevel: NonNullable<ChatTabSettingsPatch['thinkingLevel']>;
  modelConfig: AgentModelConfig;
  codexFastModeEnabled: boolean;
  interfaceMode: ChatInterfaceMode | null;
};

const HANDOFF_SUMMARY_KIND_VALUES: Record<
  HandoffSummaryKind,
  HandoffSummaryKind
> = {
  'continue-on-other-harness': 'continue-on-other-harness',
  'stale-session': 'stale-session',
  'archived-chat': 'archived-chat',
  'oversized-chat': 'oversized-chat',
};

const HANDOFF_SUMMARY_KINDS: ReadonlyMap<unknown, HandoffSummaryKind> = new Map(
  Object.values(HANDOFF_SUMMARY_KIND_VALUES).map((kind) => [kind, kind]),
);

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
  if (req.projectId === APP_ADVISOR_PROJECT_ID) {
    return {
      page: 'main',
      kind: 'app-advisor',
      chatId: req.chatId,
    };
  }
  if (isCoworkWorkspace(req.projectId)) {
    const coworkWorkspaceId =
      req.projectId === STANDALONE_CHAT_PROJECT_ID
        ? req.worktreeId
        : req.projectId;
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

function resolveStandaloneChatProjectId(
  projectId: string,
  worktreeId: string,
): string | undefined {
  if (projectId === STANDALONE_CHAT_PROJECT_ID) {
    return worktreeId;
  }
  return isCoworkWorkspace(projectId) ? projectId : undefined;
}

async function updateChatSettingsThroughCore(
  target: CoreChatSettingsTarget,
  patch: ChatTabSettingsPatch,
  canCommitSettings?: ChatPairingCheck,
  legacyCodexEffort = false,
): Promise<ChatCommandResult> {
  const { projectId, worktreeId, chatId } = target;
  const commandId = `settings-${randomUUID()}`;
  if (!chatCommandRuntime) throw canopyCapabilityUnavailableError();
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
  } else {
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
    ...savedChatModelEffects(() => chatSettingsWindow()),
    effects: chatSettingsLiveEffects(),
    changeModel: (change, port) =>
      changeChatModelThroughCore(change, port, chatSettingsWindow),
  });
}

function savedChatModelEffects(
  getWindow: () => BrowserWindow | null,
): Pick<ChatSettingsHostDependencies, 'readTab' | 'applyModel'> {
  return {
    readTab: (target) =>
      readCanonicalChatTab(target.projectId, target.worktreeId, target.chatId),
    applyModel: async (target, model, providerType) => {
      await createElectronChatModelChangeOwnerHost({ getWindow }).apply({
        ...target,
        model,
        providerType,
      });
    },
  };
}

export const applyChatPluginSelectionsUpdate: (
  request: ChatUpdatePluginsRequest,
  options?: { readonly committed?: true },
) => Promise<ChatUpdatePluginsResponse> = () =>
  Promise.reject(chatStateConstructionRefusal());

async function checkWaitingHookScope({
  projectId,
  worktreeId,
  chatId,
}: {
  projectId: string;
  worktreeId: string;
  chatId: string;
}): Promise<void> {
  const budget = 15_000;
  const started = performance.now();
  const deadline = Date.now() + budget;
  const expired = (): Error => new Error('The waiting chat check timed out.');
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(expired()), budget);
      }),
      dispatchCanonicalChatCommand({
        schemaVersion: 1,
        commandId: `approval-mode-${randomUUID()}`,
        projectId,
        worktreeId,
        command: { type: 'chat.patch_tab_settings', tabId: chatId, patch: {} },
      }),
    ]);
    if (performance.now() - started >= budget || Date.now() >= deadline)
      throw expired();
    if (
      result.outcome !== 'not_found' &&
      result.outcome !== 'applied' &&
      result.outcome !== 'already_applied'
    )
      throw new Error('The waiting chat check failed.');
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function commitCanonicalApprovalMode(
  projectId: string,
  worktreeId: string,
  chatId: string,
  approvalMode: ApprovalMode,
  requireTab = false,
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
    (requireTab || result.outcome !== 'not_found')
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
  daemonCommits?: boolean;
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
  core?: CoreModelChangeCommit,
  canCommitSettings?: () => boolean,
  expectedProviderType?: AgentProviderType,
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
    },
  };
  if (core) {
    const result = await core.commit(request);
    core.onCommitted(result);
    return { result, daemonRouted: core.daemonCommits === true };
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
      ? registerChatModelChangePublishGuard(
          {
            ...(canCommitSettings ? { canCommit: canCommitSettings } : {}),
            ...(getWindow ? { getWindow } : {}),
          },
          [projectId, worktreeId, request.commandId],
        )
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

async function prepareNativeChatSend({
  projectId,
  worktreeId,
  chatId,
}: Pick<
  ChatSendMessageRequest,
  'projectId' | 'worktreeId' | 'chatId'
>): Promise<void> {
  const terminalService = getClaudeTerminalSessionService();
  const terminalState = terminalService.getState(projectId, worktreeId, chatId);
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

const readTabToSend = ({
  projectId,
  worktreeId,
  chatId,
}: Pick<
  ChatSendMessageRequest,
  'projectId' | 'worktreeId' | 'chatId'
>): Promise<PersistedChatTab | undefined> =>
  readRepeatingWhileBusy(() =>
    readCanonicalChatTab(projectId, worktreeId, chatId, false, true),
  ).catch((error: unknown) => {
    throw isServiceBusy(error) && error instanceof CanopyOperationError
      ? atStage(error, 'before_save')
      : error;
  });

async function readDaemonSendTab(chat: {
  projectId: string;
  worktreeId: string;
  chatId: string;
}): Promise<PersistedChatTab> {
  const tab = await readTabToSend(chat);
  if (!tab || !isChatTabFieldRead(tab, 'approvalMode'))
    throw new Error('The chat for this message could not be read.');
  return tab;
}

type RemoteSendPin = { canCommit?: ChatPairingCheck };

async function decideRemoteSend(
  req: ChatSendMessageRequest,
): Promise<{ refusal: string; readError?: unknown } | null> {
  return withModelChangeLock(
    buildSessionKey(req.projectId, req.worktreeId, req.chatId),
    async () => {
      let tab: PersistedChatTab | undefined;
      try {
        tab = await readTabToSend(req);
      } catch (readError) {
        return {
          refusal: saysServiceBusy(readError)
            ? SERVICE_BUSY_SEND_MESSAGE
            : REMOTE_SEND_READ_REFUSAL,
          readError,
        };
      }
      const refusal =
        !tab || tab.kind === 'file' || !chatTabHasStarted(tab)
          ? null
          : sendSettingsRefusal(req, tab);
      return refusal === null ? null : { refusal };
    },
  );
}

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

async function backgroundServiceRefusalResult(
  event: IpcMainInvokeEvent | undefined,
  error: unknown,
  failsCall = false,
): Promise<ChatSendMessageResult> {
  const remote =
    event !== undefined && resolveRemoteBridgeSender(event.sender) !== null;
  const message =
    (remote ||
    failsCall ||
    isServiceBusy(error) ||
    !(await isBackgroundServiceDown())
      ? deviceRefusalWords(error)
      : undefined) ??
    backgroundServiceRefusalMessage(await currentSecurityPolicy());
  if (failsCall || (remote && !remoteBridgeReadsSendRefusal(event.sender)))
    throw classifyError(new Error(message), 'external.service_unavailable');
  return {
    refusedSend: {
      code: 'background_service_unavailable',
      message,
    },
  };
}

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

function messageRefusalResult(
  event: IpcMainInvokeEvent | undefined,
  refusal: MessageRefusedBeforeSaveError,
): ChatSendMessageResult {
  if (takesAnyAnswerForSent(event))
    throw classifyError(
      refusal.shownCopy ? refusal : new Error(refusal.message),
      'input.not_accepted',
    );
  const fromDevice =
    event !== undefined && resolveRemoteBridgeSender(event.sender) !== null;
  return {
    refusedSend: {
      code: fromDevice ? 'background_service_unavailable' : refusal.code,
      message: refusal.message,
    },
  };
}

function takesAnyAnswerForSent(event: IpcMainInvokeEvent | undefined): boolean {
  return (
    event !== undefined &&
    resolveRemoteBridgeSender(event.sender) !== null &&
    !remoteBridgeReadsSendRefusal(event.sender)
  );
}

const PAIRED_UNSAVED_REASONS: ReadonlySet<unknown> = new Set([
  'paired_message_cannot_wait',
  'paired_message_unserved',
]);

function pairedWaitRefusal(
  error: unknown,
): MessageRefusedBeforeSaveError | undefined {
  if (!(error instanceof CanopyOperationError)) return undefined;
  const facts = errorFacts(error);
  if (!PAIRED_UNSAVED_REASONS.has(facts.reason)) return undefined;
  logMainProcessWarn(
    "[chat] A paired device's message was refused before it was saved",
    facts,
  );
  return new MessageRefusedBeforeSaveError(error.message);
}

async function pairedWaitAnswer(
  event: IpcMainInvokeEvent | undefined,
  req: ChatSendMessageRequest,
  refusal: MessageRefusedBeforeSaveError,
): Promise<ChatSendMessageResult> {
  if (takesAnyAnswerForSent(event))
    throw await notSentToDevice(req, new Error(refusal.message));
  return { refusedSend: { code: refusal.code, message: refusal.message } };
}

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
  const provider =
    model === tab.model && req.executionHarness === undefined
      ? savedProvider
      : harness
        ? getProviderForChatModel(model, harness)
        : getProviderForModel(model);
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
    preferences &&
    readModelDefaults(
      preferences,
      isBotProjectId(req.projectId)
        ? 'chat'
        : modelDefaultsScope({
            coworkProject: isCoworkWorkspace(req.projectId),
          }),
    ).byProvider[providerType];
  const thinkingLevel = normalizeThinkingForProvider(
    (providerChanged ? providerDefaults?.thinkingLevel : undefined) ??
      previousTab.modelConfig?.thinkingLevel ??
      previousTab.thinkingLevel ??
      'high',
    providerType,
  );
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

  let interfaceMode = previousTab.interfaceMode ?? null;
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

  return {
    thinkingLevel: modelConfig.thinkingLevel,
    modelConfig,
    codexFastModeEnabled: modelConfig.fastMode,
    interfaceMode,
  };
}

async function prepareSendModel(
  req: ChatSendMessageRequest,
  getWindow: () => BrowserWindow | null,
  remote?: RemoteSendPin,
): Promise<ChatSendMessageRequest> {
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

export async function changeChatModel(
  req: ModelChangeRequest,
  getWindow: () => BrowserWindow | null = () => null,
  options: {
    core?: CoreModelChangeCommit;
    remote?: boolean;
    oneWindow?: boolean;
    legacyCodexEffort?: boolean;
    canCommit?: () => boolean;
  } = {},
): Promise<boolean> {
  assertWritableScope(req.projectId);
  return withModelChangeLock(
    buildSessionKey(req.projectId, req.worktreeId, req.chatId),
    () => changeChatModelLocked(req, getWindow, options),
  );
}

export async function changeChatModelThroughCore(
  change: CoreChatModelChange,
  port: ChatSettingsCommitPort,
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
          ...(change.daemonCommits ? { daemonCommits: true } : {}),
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
    false,
    options.core !== undefined,
  );
  const selectedHarness = resolveChatModelChangeHarness(
    previousTab,
    model,
    req.executionHarness,
  );
  if (!selectedHarness || !supportsChatHarnessChoice(model, selectedHarness))
    return false;
  await assertAgentModelAdmission(
    model,
    {
      projectId: req.projectId,
      worktreeId: req.worktreeId,
      chatId: req.chatId,
      executionHarness: selectedHarness,
    },
    { askOnce: true },
  );
  const previousProvider =
    previousTab?.providerType ??
    (previousTab?.model ? getProviderForModel(previousTab.model) : undefined);
  const selectedProvider = getProviderForChatModel(model, selectedHarness);
  const switchesInPlace = canSwitchProviderInPlace(
    previousProvider,
    selectedProvider,
  );
  const leftoverHarness = previousTab && leftoverHarnessOf(previousTab);
  const dropsLeftover =
    leftoverHarness !== undefined &&
    selectedProvider === 'codex' &&
    selectedHarness === 'codex';
  const startedHarness =
    previousTab && chatTabHasStarted(previousTab)
      ? dropsLeftover
        ? selectedHarness
        : (previousTab.executionHarness ??
          inferLegacyExecutionHarness({
            model: previousTab.model,
            providerType: previousTab.providerType,
            hasStarted: true,
          }))
      : undefined;
  const lockedHarness = options.remote
    ? req.providerSwitchConfirmed === true &&
      previousProvider !== selectedProvider
      ? undefined
      : startedHarness
    : (req.lockedHarness ??
      (options.core && !switchesInPlace ? startedHarness : undefined));
  if (
    options.remote &&
    req.providerSwitchConfirmed !== true &&
    startedHarness !== undefined &&
    previousProvider !== undefined &&
    previousProvider !== selectedProvider
  )
    return false;
  if (
    options.remote &&
    previousProvider !== selectedProvider &&
    (await hasLiveClaudeTerminalTurn(req))
  )
    return false;
  if (
    ((selectedHarness === 'copilot' || selectedHarness === 'opencode') &&
      (req.projectId === PIPELINE_EDITOR_PROJECT_ID ||
        req.projectId === PLAN_EXPLORE_CHAT_PROJECT_ID)) ||
    (selectedHarness === 'cursor' &&
      req.projectId === PLAN_EXPLORE_CHAT_PROJECT_ID)
  )
    return false;
  if (selectedHarness === 'cursor' && !(await isCursorRuntimeAvailable())) {
    return false;
  }
  if (
    selectedHarness === 'cursor' &&
    req.projectId === PIPELINE_EDITOR_PROJECT_ID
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
  const workOwner = await resolveAiCreditsScopeOwner(
    {
      kind: 'work',
      projectId: req.projectId,
      worktreeId: req.worktreeId,
      chatId: req.chatId,
    },
    { askOnce: true },
  );
  if (await isModelBlockedByStoredPolicy(model, workOwner)) {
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
      { recyclesActiveSession: switchesInPlace || dropsLeftover },
    )
  ) {
    return false;
  }
  if (hasQueuedHookChat(req))
    resolveFreshPinHarness(model, { intent: 'hook-queue-model-change' });
  const selectedProviderType =
    selectedProvider ?? requireProviderForModel(model);
  const settings = previousTab
    ? await normalizeCanonicalModelSelection(req, previousTab, model)
    : undefined;
  if (
    ((switchesInPlace &&
      (previousProvider === 'antigravity' ||
        selectedProviderType === 'antigravity')) ||
      (dropsLeftover && leftoverHarness === 'antigravity')) &&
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
    options.core,
    options.canCommit,
    options.remote ? previousProvider : undefined,
    options.remote && req.providerSwitchConfirmed !== true,
    options.legacyCodexEffort,
    getWindow,
  );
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
  const pushStandaloneModel = (): void => {
    const standaloneChatProjectId = resolveStandaloneChatProjectId(
      req.projectId,
      req.worktreeId,
    );
    if (standaloneChatProjectId)
      sendToWindow(getWindow(), IPC_CHANNELS.standaloneChatMetaUpdated, {
        projectId: standaloneChatProjectId,
        chatId: req.chatId,
        providerType: selectedProviderType,
      });
  };
  if (daemonRouted) {
    if (options.core && committed.outcome === 'applied') pushStandaloneModel();
    if (options.core && committed.outcome === 'already_applied')
      await repairLiveModel(savedChatModelEffects(getWindow), {
        target: {
          projectId: req.projectId,
          worktreeId: req.worktreeId,
          chatId: req.chatId,
        },
        model,
        providerType: selectedProviderType,
      });
    return true;
  }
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

  pushStandaloneModel();
  return true;
}

type ChatSendMessageHandler = (
  event: IpcMainInvokeEvent | undefined,
  request: ChatSendMessageRequest,
  authorization?: AuthorizedChatDispatch,
  canCommit?: ChatPairingCheck,
  remoteSend?: boolean,
  onTurnAccepted?: () => void,
  prompt?: ComposerPrompt,
  keptBotModeOrigins?: BotModeOrigins,
  localComposer?: LocalComposerPress,
) => Promise<ChatSendMessageResult>;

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

function assertStoredFieldRead(
  tab: PersistedChatTab | undefined,
  field: 'pendingSystemInstructions' | 'sdkSessionId',
): void {
  if (tab && !isChatTabFieldRead(tab, field))
    throw canopyCapabilityUnavailableError();
}

async function withStoredPendingSystemInstructions(
  req: ChatSendMessageRequest,
): Promise<ChatSendMessageRequest> {
  const { pendingSystemInstructions: requested, ...rest } = req;
  if (!requested?.length) return rest;
  const named = new Set(requested.map(({ id }) => id));
  const tab = await readCanonicalChatTab(
    req.projectId,
    req.worktreeId,
    req.chatId,
  );
  assertStoredFieldRead(tab, 'pendingSystemInstructions');
  const stored = tab?.pendingSystemInstructions?.filter(({ id }) =>
    named.has(id),
  );
  return stored?.length
    ? { ...rest, pendingSystemInstructions: structuredClone(stored) }
    : rest;
}

function remoteQuestionOptions(event: IpcMainInvokeEvent): {
  remoteController?: true;
  remoteInput?: true;
  legacyCodexEffort?: true;
  canCommitSend?: ChatPairingCheck;
} {
  const canCommitSend = captureRemotePairingGuard(
    event,
    listGoneRemoteBridgeIds().includes(event.sender.id)
      ? (): boolean => false
      : undefined,
  );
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

function isUnsendable(request: ChatSendMessageRequest): boolean {
  try {
    validateId(request.projectId, 'projectId');
    validateId(request.worktreeId, 'worktreeId');
    validateId(request.chatId, 'chatId');
    validateId(request.userMessageId, 'userMessageId');
    if (!isBotProjectId(request.projectId))
      validateOptionalRepoId(request.selectedRepoId, 'selectedRepoId');
    assertUntrustedChatInput(request);
    assertWritableScope(request.projectId);
    assertChatScopeAcceptsTurns(request.projectId, request.worktreeId);
    assertSendableNamesAsReceived(request);
    const references = request.fileReferences;
    if (references?.some((reference) => 'file' in reference))
      validateMentionSend(request, references);
    return isPipelineEditorChatTarget(request);
  } catch {
    return true;
  }
}

function registerSendMessageHandler(
  channel: typeof IPC_CHANNELS.chatSendMessage,
  handler: ChatSendMessageHandler,
  options: Parameters<
    typeof registerIpcHandler<[WindowChatSendRequest], ChatSendMessageResult>
  >[2],
): void {
  registerIpcHandler<[WindowChatSendRequest], ChatSendMessageResult>(
    channel,
    (event: IpcMainInvokeEvent | undefined, ...args) => {
      const stillPaired = event && remoteBridgeCommitGuard(event.sender);
      const [request] = args;
      const send = (): Promise<ChatSendMessageResult> =>
        handler(event, request);
      return trackChatCommand(
        stillPaired?.() && !isUnsendable(request)
          ? countPairedPress(request, stillPaired, send)
          : send(),
      );
    },
    options,
  );
}

type ChatSendRoute = 'daemon' | 'main_hosted';

function chatSendRoute(request: ChatSendMessageRequest): ChatSendRoute {
  if (offeredMainHostedTurn(request)) return 'main_hosted';
  const route = isPipelineEditorChatTarget(request)
    ? resolveChatMessagingRoute()()
    : resolveChatSendRoute()(isBotProjectId(request.projectId) ? {} : request);
  return route === 'daemon' ? 'daemon' : 'main_hosted';
}

async function hostedBridge(
  event: IpcMainInvokeEvent | undefined,
  req: ChatSendMessageRequest,
  canCommit: ChatPairingCheck | undefined,
): Promise<VoiceBridgeIdentity | undefined> {
  const offered = offeredMainHostedTurn(req);
  if (offered) return offered.target.remoteBridge;
  let remoteBridge: VoiceBridgeIdentity | undefined;
  if (req.remoteInput) {
    if (!event || !chatCommandRuntime) throw canopyCapabilityUnavailableError();
    const { voiceBridgeFor } = await import('../voice/voice-bridge');
    assertChatPairingAuthorized(canCommit);
    remoteBridge = voiceBridgeFor(chatCommandRuntime.resolveCaller(event));
    if (!remoteBridge) throw canopyCapabilityUnavailableError();
  }
  return remoteBridge;
}

function assertHostedSendMayStart(
  req: ChatSendMessageRequest,
  paired?: boolean,
  localComposer?: LocalComposerPress,
): void {
  const open = runningMainHostedTurn(req);
  if (open && open.target.userMessageId !== req.userMessageId)
    mainHostedFollowUp(takeStatedBilling(req).request, paired, localComposer);
  else if (
    !open &&
    pendingMainHostedTurn(req)?.target.userMessageId !== req.userMessageId &&
    !isMainHostedPromptSent(req) &&
    !unsentMainHostedPrompt(req)
  )
    assertInstructionsSaved(req);
}

const undecidedStoppedSave = (
  answer: ChatSendMessageResult | undefined,
): ChatSendMessageResult | undefined =>
  answer?.stoppedSave === 'pending' ? answer : undefined;

async function sendMainHosted(
  event: IpcMainInvokeEvent | undefined,
  req: ChatSendMessageRequest,
  getWindow: () => BrowserWindow | null,
  canCommit: ChatPairingCheck | undefined,
  remoteSend: boolean | undefined,
  onTurnAccepted: (() => void) | undefined,
  localComposer?: LocalComposerPress,
): Promise<ChatSendMessageResult> {
  const remoteBridge = await hostedBridge(event, req, canCommit);
  assertHostedSendMayStart(req, !!remoteBridge || !!remoteSend, localComposer);
  const request = await prepareSendModel(
    req,
    getWindow,
    remoteSend ? { canCommit } : undefined,
  );
  if (
    remoteBridge &&
    canCommit &&
    !offeredMainHostedTurn(request) &&
    !runningMainHostedTurn(request, { includePending: true }) &&
    !waitsForOffer(takeStatedBilling(request).request)
  ) {
    if (isTerminalBackedInterfaceMode(request.interfaceMode))
      await prepareNativeChatSend(request);
    const { startPairedWindowSend } =
      await import('../canopy-runtime/paired-window-send');
    const started = await startPairedWindowSend(request, {
      bridge: remoteBridge,
      canCommit,
    });
    if (started) return started;
  }
  const dispatch = await prepareMainHostedDispatch(
    request,
    {
      beforeCommit: () => checkWindowSend(request.userMessageId),
      canCommit,
      onTurnAccepted,
      localComposer: remoteBridge ? undefined : localComposer,
      requireConnectedChoices: !!event && !remoteBridge,
      ...notingUnsentStop(event),
    },
    remoteBridge,
  );
  if (!('mainHosted' in dispatch)) return dispatch;
  let failure: unknown;
  try {
    await dispatchLocalWorktreeChatMessage(
      dispatch.request,
      canCommit,
      remoteSend,
      undefined,
      undefined,
      dispatch,
    );
    return dispatch.result();
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    await dispatch.release(failure);
  }
}

function withChatScopeActivity(
  handler: ChatSendMessageHandler,
  options: { allowMainOwnedAgentInput?: boolean; askedAgain?: boolean } = {},
): ChatSendMessageHandler {
  return async (
    event,
    request,
    authorization,
    canCommit,
    remoteSend,
    onTurnAccepted,
    prompt,
    keptBotModeOrigins,
    localComposer,
  ): Promise<ChatSendMessageResult> => {
    const resolvedCanCommit = captureRemotePairingGuard(
      event,
      canCommit ?? authorization?.canDispatch,
    );
    if (
      (resolvedCanCommit !== undefined ||
        (event !== undefined &&
          resolveRemoteBridgeSender(event.sender) !== null)) &&
      (isPipelineEditorChatTarget(request) || !pairedTaskOpen(request))
    )
      throw remotePipelineEditorSendRefusal();
    if (options.allowMainOwnedAgentInput !== true) {
      assertUntrustedChatInput(request);
    }
    assertWritableScope(request.projectId);
    assertChatScopeAcceptsTurns(request.projectId, request.worktreeId);
    if (
      options.askedAgain &&
      event &&
      !resolvedCanCommit &&
      !isRemoteBridgeSender(event.sender)
    ) {
      const held = heldSendAnswer(request);
      if (held) return await held;
    }
    await assertCoworkChatRootPresent(request.projectId, request.worktreeId);
    checkWindowSend(request.userMessageId);
    assertChatPairingAuthorized(resolvedCanCommit);
    const fromDevice =
      !!remoteSend ||
      resolvedCanCommit !== undefined ||
      (event !== undefined && isRemoteBridgeSender(event.sender));
    request = await withStoredSendSettings(request, {
      instructions: takesStoredInstructions(request, fromDevice),
      fromDevice,
      askedAgain: options.askedAgain,
      localComposer,
    });
    checkWindowSend(request.userMessageId);
    assertChatPairingAuthorized(resolvedCanCommit);
    const run = (): Promise<ChatSendMessageResult> => {
      checkWindowSend(request.userMessageId);
      return handler(
        event,
        request,
        authorization,
        resolvedCanCommit,
        remoteSend,
        onTurnAccepted,
        prompt,
        keptBotModeOrigins,
        localComposer,
      );
    };
    if (chatSendRoute(request) === 'daemon') {
      await assertDaemonOwesNothing(request);
      assertChatPairingAuthorized(resolvedCanCommit);
      return run();
    }
    return withMainHostedChatReads(request, run).catch((error: unknown) => {
      if (isMainHostedSendQueued(error)) return { disposition: 'dispatched' };
      throw error;
    });
  };
}

function departedComposer(
  event: IpcMainInvokeEvent | undefined,
  request: WindowChatSendRequest,
): boolean {
  if (
    !event ||
    isRemoteBridgeSender(event.sender) ||
    remoteBridgeCommitGuard(event.sender) ||
    isStoppedSendRequest(request) ||
    offeredMainHostedTurn(request)
  )
    return false;
  if (
    request.composerOwner !== getWorkspaceContextService().identityGeneration()
  )
    return true;
  assertUntrustedChatInput(request);
  const source = request.initiationSource;
  if (
    'admittedApproval' in request ||
    'watcherFired' in request ||
    'watcherDeliveryId' in request ||
    request.hiddenContext?.kind === 'canopy-watcher-event' ||
    (source !== undefined &&
      source !== 'user' &&
      source !== 'app_advisor' &&
      source !== 'automation')
  )
    throw new Error('Invalid window send provenance.');
  return false;
}

const windowScope = (
  accessors: WindowAccessors,
  handler: (
    event: IpcMainInvokeEvent | undefined,
    request: ChatSendMessageRequest,
    canCommit?: ChatPairingCheck,
    localComposer?: LocalComposerPress,
  ) => Promise<ChatSendMessageResult>,
): ChatSendMessageHandler => {
  return async (
    event,
    input: WindowChatSendRequest,
    authorization,
    canCommit,
  ) => {
    if (!authorization && !canCommit && departedComposer(event, input))
      return { ownerChanged: true };
    const { composerRunId, composerOwner: _owner, ...request } = input;

    const fromDevice =
      canCommit !== undefined ||
      (event !== undefined && isRemoteBridgeSender(event.sender));
    const leftTerminal = event && terminalHandoverOf(request);
    if (
      leftTerminal &&
      (leftTerminal === 'refused' ||
        fromDevice ||
        isStoppedSendRequest(request))
    )
      return {
        refusedSend: {
          code: 'workflow_chat_send_refused',
          message: HANDOVER_CHANGED_MESSAGE,
        },
      };
    if (isStoppedSendRequest(request)) {
      if (!event || fromDevice) throw canopyCapabilityUnavailableError();
      return await answerStoppedSend(request);
    }
    const windowPress =
      event &&
      !authorization &&
      !fromDevice &&
      !remoteBridgeCommitGuard(event.sender) &&
      !offeredMainHostedTurn(request);
    if (windowPress && leftTerminal)
      return withWindowSend(
        request.userMessageId,
        () => _owner === getWorkspaceContextService().identityGeneration(),
        () =>
          whileSendArrives(request, async () => {
            await leftTerminal();
            return { disposition: 'dispatched' };
          }),
      );
    const localComposer =
      windowPress &&
      event &&
      (request.initiationSource === undefined ||
        request.initiationSource === 'user')
        ? beginComposerPress(
            request,
            isOwnAppWindowMainFrame(event, [
              accessors.getMainWindow(),
              accessors.getAppAdvisorWindow(),
            ])
              ? composerRunId
              : undefined,
          )
        : undefined;
    try {
      const send = withChatScopeActivity(
        (caller, message, _authorization, guard) =>
          handler(caller, message, guard, localComposer),
        { askedAgain: true },
      );
      const run = (): Promise<ChatSendMessageResult> =>
        send(
          event,
          request,
          authorization,
          canCommit,
          undefined,
          undefined,
          undefined,
          undefined,
          localComposer,
        );
      const dispatch = async (): Promise<ChatSendMessageResult> => {
        try {
          return await (windowPress ? inSendOrder(request, run) : run());
        } catch (error) {
          if (
            !localComposer ||
            !(error instanceof WorkflowChatSendRefusedError)
          )
            throw error;
          if (!unsentStopOf(event)) localComposer.assertFresh();
          return { refusedSend: { code: error.code, message: error.message } };
        }
      };
      const answer: ChatSendMessageResult = windowPress
        ? await withWindowSend(
            request.userMessageId,
            () => _owner === getWorkspaceContextService().identityGeneration(),
            () =>
              isChatStateConstructionAdmitted()
                ? dispatch()
                : whileSendArrives(request, dispatch),
          )
        : await dispatch();
      if (
        !answer.refusedSend?.saved &&
        (answer.refusedSend?.code === 'background_service_unavailable' ||
          answer.refusedSend?.code === 'split_locked' ||
          copilotServiceRefusal(answer.refusedSend?.code, undefined)) &&
        !unsentStopOf(event)
      )
        localComposer?.assertNoEarlierAttempt();
      endUnsentStop(event, answer, stoppedSendSaving);
      return answer;
    } catch (error) {
      const held =
        unsentStopOf(event) || fromDevice ? undefined : heldSendAnswer(request);
      if (held) return await held;
      endUnsentStop(event, 'returned', stoppedSendSaving);
      if (!localComposer || unsentStopOf(event)) throw error;
      const refusedSend = localComposer.refusalOf(error);
      logMainProcessWarn(
        refusedSend
          ? '[chat] A message was not sent'
          : '[chat] A send failed after it may have been saved',
        sendFailureFacts(error),
      );
      if (refusedSend) return { refusedSend };
      throw error;
    } finally {
      localComposer?.finish();
    }
  };
};

interface StopManner {
  readonly onNothing?: () => void;
  readonly leavesWaiting?: true;
}

const stoppingArrivals =
  (
    stop: (
      event: IpcMainInvokeEvent,
      req: ChatCancelIpcRequest,
      manner: StopManner,
    ) => Promise<ChatCancelResult>,
  ) =>
  async (
    event: IpcMainInvokeEvent,
    req: ChatCancelIpcRequest,
  ): Promise<ChatCancelResult> => {
    const sends =
      remoteBridgeIsOneWindow(event.sender) ||
      remoteBridgeCommitGuard(event.sender)
        ? []
        : arrivingSends(req, req.expectedUserMessageId);
    const retryWaits =
      req.expectedUserMessageId === undefined &&
      runningMainHostedTurn(req, { includePending: true }) === undefined &&
      hasActiveTransientRetryForChat(req);
    let nothing = false;
    let answer: ChatCancelResult = {};
    let failure: { readonly error: unknown } | undefined;
    try {
      answer = await stop(event, req, {
        onNothing: () => {
          nothing = true;
        },
      });
    } catch (error) {
      if (!nothing) throw error;
      failure = { error };
    }
    if (!nothing && !retryWaits && answer.outcome !== 'turn_not_active')
      return answer;
    for (const { messageId, stoppable } of sends) {
      try {
        await answerStopInTime(stoppable, () => false);
        const stopped = await stop(
          event,
          { ...req, expectedUserMessageId: messageId },
          { leavesWaiting: true },
        );
        if (stopped.outcome === 'stop_requested') answer = stopped;
      } catch (error) {
        failure ??= { error };
      }
    }
    if (failure) throw failure.error;
    return answer;
  };

async function answerStoppedSend({
  savesStopped: _savesStopped,
  stoppedOwner,
  ...request
}: StoppedSendRequest): Promise<ChatSendMessageResult> {
  void _savesStopped;
  const result = (
    end: Awaited<ReturnType<typeof saveStoppedSend>>,
  ): ChatSendMessageResult => {
    if (end === 'saved') return { disposition: 'already_accepted' };
    if (end === 'waits') return { disposition: 'dispatched' };
    const { code, message } = new WorkflowChatSendRefusedError(
      'Your stopped message could not be saved.',
    );
    return { refusedSend: { code, message } };
  };
  try {
    assertUntrustedChatInput(request);
    validateId(request.projectId, 'projectId');
    validateId(request.worktreeId, 'worktreeId');
    validateId(request.chatId, 'chatId');
    validateId(request.userMessageId, 'userMessageId');
  } catch (error) {
    logMainProcessWarn('[chat] A stopped message can not be saved', error);
    return result('refused');
  }
  if (!stoppedOwner || (await readMessageOwner()) !== stoppedOwner)
    throw new StoppedSendOwnerAwayError();
  return holdRecoveredSend(
    request,
    saveStoppedSend(request, stoppedOwner, true).then(result),
  );
}

export async function stopChatForUser(
  req: ChatCancelIpcRequest,
  expectedUserMessageId?: string,
  runningOnly = false,
  withdrawWaiting = false,
  leavesWaiting?: true,
): Promise<ChatCancelResult | null> {
  assertWritableScope(req.projectId);
  const turn = runningMainHostedTurn(req);
  const running = turn?.target.userMessageId;
  if (
    running !== undefined &&
    turn?.isClaimConfirmed &&
    (expectedUserMessageId ?? running) === running
  )
    void limitedDaemonStop()
      .stopRetry({
        projectId: req.projectId,
        worktreeId: req.worktreeId,
        chatId: req.chatId,
        expectedUserMessageId: running,
      })
      .catch((error: unknown) =>
        logMainProcessWarn('[chat-stop] Daemon queue not told', error),
      );
  const stopped = await stopMainHostedSend(
    req,
    expectedUserMessageId,
    runningOnly,
    {
      withdrawWaiting,
      ...(leavesWaiting && { leavesWaiting }),
      ...(!runningOnly && req.localStopId && { localStopId: req.localStopId }),
    },
  );
  if (stopped) return {};
  return expectedUserMessageId === undefined
    ? { outcome: 'turn_not_active' }
    : null;
}

export function registerChatHandlers(
  accessors: WindowAccessors,
  runtime?: DesktopCanopyRuntimeAccessors,
): void {
  chatCommandRuntime = runtime;
  subscribeCanopyCloudAccountChanges((entry): void => {
    if (entry === null) forgetMainHostedStops();
  });
  const getWindow = accessors.getMainWindow;
  chatSettingsWindow = getWindow;
  setCoreChatSettingsHost(createInstalledChatSettingsHost());
  setWorktreeChatWindowAccessor(getWindow);
  deferredToolsReloadCoordinator.subscribe((event) => {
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
  setRemoteChatSendModelPreparer((req, canCommit) =>
    prepareSendModel(req, getWindow, { canCommit }),
  );
  const ownSends: Parameters<typeof createDaemonHostChatSend>[0] = {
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
  };
  setDaemonHostChatSend(createDaemonHostChatSend(ownSends));
  setDaemonAutomationRunSend(createDaemonAutomationRunSend(ownSends));
  void settleLeftAgentSends();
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
    localComposer?: LocalComposerPress,
  ): Promise<ChatSendMessageResult> => {
    const canCommit = captureRemotePairingGuard(
      event,
      explicitCanCommit ?? authorization?.canDispatch,
    );
    if (!allowMainOwnedAgentInput) assertUntrustedChatInput(req);
    if (chatSendRoute(req) !== 'main_hosted')
      throw chatStateConstructionRefusal();
    if (keptBotModeOrigins !== undefined)
      req = { ...req, botModeOrigins: keptBotModeOrigins };
    if (
      event !== undefined &&
      resolveRemoteBridgeSender(event.sender) !== null
    ) {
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
      approvalMode: requestedApprovalMode,
      model,
      providerType,
      selectedRepoId,
      assistantMode,
    } = req;
    const isPipelineEditorTarget = isPipelineEditorTurnTarget(
      projectId,
      worktreeId,
    );
    if (!isBotProjectId(projectId) && !isPipelineEditorTarget) {
      void latchFirstTaskSubmitted(new Date().toISOString());
    }
    if (isBotProjectId(projectId)) {
      await assertBackgroundServiceReachable();
      const remoteBridge =
        req.remoteInput &&
        !isHostedBotAgentDelivery(req) &&
        !isHostedBotDecisionDelivery(req)
          ? await hostedBridge(event, req, canCommit)
          : undefined;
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
          daemon: {
            ...(event && !remoteBridge && localComposer && { localComposer }),
            caller: () =>
              event && chatCommandRuntime
                ? chatCommandRuntime.resolveCaller(event)
                : undefined,
            onPromptHandedOff: (handedOff) =>
              scheduleDaemonChatTitle(handedOff, {
                schedule: scheduleChatSummary,
                getWindow: accessors.getMainWindow,
                resolveCwd: resolveWorktreeCwd,
                isCowork: isCoworkWorkspace,
                workOwner: resolveInvocationWorkOwner({
                  projectId: handedOff.projectId,
                  worktreeId: handedOff.worktreeId,
                }),
              }),
          },
          ...(remoteBridge ? { remoteBridge } : {}),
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
      assertNotLegacyPipelineEditorScope(projectId, worktreeId);
      throw canopyCapabilityUnavailableError();
    }
    if (assistantMode === 'app-advisor' || isBotProjectId(projectId)) {
      throw new Error('Invalid App Advisor chat target.');
    }
    validateId(projectId, 'projectId');
    validateId(worktreeId, 'worktreeId');
    validateId(chatId, 'chatId');
    validateId(userMessageId, 'userMessageId');
    validateOptionalRepoId(selectedRepoId, 'selectedRepoId');
    if (!isCoworkWorkspace(projectId)) {
      cancelTransientRetryForChat(
        { projectId, worktreeId, chatId },
        'manual-send',
      );
      assertNotSplitLocked(projectId, worktreeId, 'sending a chat message');
      if (authorization)
        consumeDispatchAuthorization(authorization, {
          projectId,
          worktreeId,
          chatId,
          userMessageId,
        });
      const requestedProviderType =
        providerType ?? (model ? requireProviderForModel(model) : 'claude');
      const effectiveModelSource = model ? getModelSource(model) : undefined;
      const effectiveExecutionHarness =
        (model
          ? resolveFreshPinHarness(model, { intent: 'turn-routing' })
          : undefined) ??
        (requestedProviderType === 'ollama' ? 'claude' : requestedProviderType);
      if (effectiveExecutionHarness === 'opencode') {
        if (!(await isOpenCodeRuntimeAvailable()))
          throw new Error('Connect OpenCode in Settings before sending.');
        await assertOpenCodeSelectionAvailable({
          model:
            model ?? getSessionSelectedModel(projectId, worktreeId, chatId),
          session: { projectId, worktreeId, chatId },
        });
      }
      if (effectiveExecutionHarness === 'copilot') {
        if (!(await isCopilotRuntimeAvailable())) {
          await assertCopilotServiceTakesSends();
          throw new Error('Connect Copilot in Settings to send with Copilot.');
        }
        const copilotModel =
          model ?? getSessionSelectedModel(projectId, worktreeId, chatId);
        if (!copilotModel)
          throw new Error('Choose a GitHub Copilot model before sending.');
        await assertCopilotModelAvailable(copilotModel).catch(
          (error: unknown) => {
            throw copilotSendRefusal(error);
          },
        );
      }
      if (
        requestedProviderType === 'claude' &&
        effectiveExecutionHarness !== 'cursor' &&
        effectiveExecutionHarness !== 'copilot' &&
        effectiveExecutionHarness !== 'opencode' &&
        (effectiveModelSource === undefined ||
          effectiveModelSource === 'claude-managed')
      )
        await prepareNativeChatSend({ projectId, worktreeId, chatId });
    } else if (
      req.executionHarness === 'copilot' ||
      providerType === 'copilot' ||
      isCopilotModel(
        model ?? getSessionSelectedModel(projectId, worktreeId, chatId) ?? '',
      )
    )
      await assertCopilotServiceTakesSends();
    const dispatchStartedAt = Date.now();
    let sent: ChatSendMessageResult;
    try {
      assertChatPairingAuthorized(canCommit);
      req = withComposerPrompt(req, prompt);
      sent = await sendMainHosted(
        event,
        req,
        getWindow,
        canCommit,
        remoteSend,
        onTurnAccepted,
        localComposer,
      );
    } catch (error) {
      const harnessRefusal = findModelHarnessAssignmentsRefusal(error);
      if (harnessRefusal) {
        if (!event) throw error;
        return modelHarnessAssignmentsRefusalResult(event, harnessRefusal);
      }
      if (isModelGatewayRefusal(error))
        return {
          refusedSend: { code: error.code, message: error.message },
        };
      const cannotWait = pairedWaitRefusal(error);
      if (cannotWait && event) return pairedWaitAnswer(event, req, cannotWait);
      if (isRefusedBeforeSave(error)) {
        if (
          !event ||
          (localComposer && isUnreadRefusal(error)) ||
          (unsentStopOf(event) && isUnreadRefusal(error)) ||
          takesAnyAnswerForSent(event)
        )
          throw error;
        return backgroundServiceRefusalResult(event, error);
      }
      if (turnCouldNotStart(error))
        throw classifyError(error, 'external.service_unavailable');
      const refusedAuthDependencies = describeTurnAuthRefusal(error);
      if (!refusedAuthDependencies) throw error;
      return { refusedAuthDependencies };
    }
    const undecided = undecidedStoppedSave(sent);
    if (undecided) return undecided;
    await clearUsageLimitedChat(
      { projectId, worktreeId, chatId },
      { onlyIfDetectedBefore: dispatchStartedAt },
    );
    return { disposition: sent.disposition ?? 'dispatched' };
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
      localComposer,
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
        localComposer,
      ),
  );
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
  setRemoteChatBotSender(async (request, canCommit) => {
    const { sendHostedBotAgent } =
      await import('../app-advisor/hosted-bot-senders');
    return sendHostedBotAgent(request, canCommit, (message) =>
      dispatchMainOwnedAgentChatMessageNow(
        undefined,
        message,
        undefined,
        canCommit,
      ),
    );
  });
  registerSendMessageHandler(
    IPC_CHANNELS.chatSendMessage,
    windowScope(accessors, async (event, req, canCommit, localComposer) => {
      const received = req;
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
      try {
        assertChatScopeAcceptsTurns(req.projectId, req.worktreeId);
        let unsendableName: MessageRefusedBeforeSaveError | undefined;
        if (
          event !== undefined &&
          resolveRemoteBridgeSender(event.sender) !== null
        )
          try {
            assertSendableNamesAsReceived(req);
          } catch (error) {
            if (!(error instanceof MessageRefusedBeforeSaveError)) throw error;
            unsendableName = error;
          }
        else assertSendableFileNames(req);
        if (req.watcherFired && req.watcherDeliveryId)
          await assertWatcherDeliveryIngress(req);
        assertChatPairingAuthorized(canCommit);
        const {
          resumesInterruptedTurn: _resumes,
          autoResume: _autoResume,
          agentSent: _agentSent,
          admittedApproval: _admitted,
          consolidatedWatcherUserMessageIds: _consolidatedWatcherIds,
          watcherPartSnapshots: _watcherPartSnapshots,
          turnSource: _turnSource,
          writtenByPerson,
          ...composerReq
        } = req;
        void _turnSource;
        void _resumes;
        void _autoResume;
        void _agentSent;
        void _admitted;
        void _consolidatedWatcherIds;
        void _watcherPartSnapshots;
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
          ...(writtenByPerson &&
            event !== undefined &&
            !isRemoteBridgeSender(event.sender) && { writtenByPerson }),
          initiationSource: isUsageInitiationSource(req.initiationSource)
            ? req.initiationSource
            : 'user',
        };
        if (
          req.model &&
          req.initiationSource === 'user' &&
          freshPinAwaitsAssignments(req.model) &&
          !isPipelineEditorChatTarget(req) &&
          (canCommit || chatSendRoute(req) === 'daemon')
        ) {
          const model = req.model;
          const checked = await onSavedHarness(req);
          assertChatPairingAuthorized(canCommit);
          checkWindowSend(req.userMessageId);
          req = {
            ...checked,
            executionHarness:
              checked.executionHarness ??
              resolveFreshPinHarness(model, { intent: 'turn-routing' }),
          };
        }
        const route = chatSendRoute(req);
        if (route === 'main_hosted' && 'remoteBridge' in req)
          throw canopyCapabilityUnavailableError();
        if (
          route === 'main_hosted' &&
          (req.watcherFired !== undefined ||
            req.watcherDeliveryId !== undefined)
        )
          throw canopyCapabilityUnavailableError();
        if (
          (hasPersistentEffort(req) &&
            (route !== 'daemon' || !isCodexPersistentSendRoute(req))) ||
          (isPersistentComposerPrompt(req) && isCodexPersistentSendRoute(req))
        ) {
          if (
            route === 'main_hosted' &&
            event !== undefined &&
            !isBotProjectId(req.projectId) &&
            remoteBridgeHasLegacyEffort(event.sender)
          )
            throw new LegacyEffortRefusal();
          throw route === 'daemon'
            ? refusalFor(req, persistentEffortRefusal())
            : canopyCapabilityUnavailableError();
        }
        if (unsendableName !== undefined) {
          validateId(req.projectId, 'projectId');
          validateId(req.worktreeId, 'worktreeId');
          validateId(req.chatId, 'chatId');
          validateId(req.userMessageId, 'userMessageId');
          throw unsendableName;
        }
        if (carriesLiveShareQuote(req.text)) {
          validateId(req.projectId, 'projectId');
          validateId(req.worktreeId, 'worktreeId');
          validateId(req.chatId, 'chatId');
          validateId(req.userMessageId, 'userMessageId');
          await assertLiveShareQuoteAvailable(req, {
            daemonRoute: true,
            alreadyAccepted: false,
          });
        }
        checkWindowSend(req.userMessageId);
        const daemonRoute = route === 'daemon';
        if (!daemonRoute) sendPlaceOf(req.userMessageId)?.leave();
        if (
          event &&
          !isBotProjectId(req.projectId) &&
          !isPipelineEditorChatTarget(req)
        ) {
          await assertBackgroundServiceReachable();
          assertChatPairingAuthorized(canCommit);
          checkWindowSend(req.userMessageId);
        }
        if (daemonRoute && req.projectId !== PIPELINE_EDITOR_PROJECT_ID) {
          try {
            assertNotSplitLocked(
              req.projectId,
              req.worktreeId,
              'sending a chat message',
            );
          } catch (error) {
            if (
              !(error instanceof SplitLockError) ||
              !localComposer ||
              unsentStopOf(event)
            )
              throw error;
            localComposer.assertFresh();
            return {
              refusedSend: { code: 'split_locked', message: error.message },
            };
          }
        }
        if (daemonRoute && isPipelineEditorChatTarget(req)) {
          assertNotLegacyPipelineEditorScope(req.projectId, req.worktreeId);
          if (
            canCommit !== undefined ||
            (event !== undefined && isRemoteBridgeSender(event.sender))
          )
            throw remotePipelineEditorSendRefusal();
          await assertBackgroundServiceReachable();
        }
        const workflowSend =
          daemonRoute && isPipelineEditorChatTarget(req)
            ? await prepareWorkflowAssistantSend(req, botModeOrigins).catch(
                (error: unknown): never => {
                  if (
                    error instanceof WorkflowChatSendRefusedError &&
                    !unsentStopOf(event)
                  )
                    localComposer?.assertNoEarlierAttempt();
                  throw error;
                },
              )
            : undefined;
        if (workflowSend) req = workflowSend.request;
        if (
          daemonRoute &&
          isTerminalBackedInterfaceMode(req.interfaceMode) &&
          !isCoworkWorkspace(req.projectId) &&
          !isBotProjectId(req.projectId) &&
          req.projectId !== PIPELINE_EDITOR_PROJECT_ID &&
          !req.remoteInput &&
          (req.initiationSource === 'user' ||
            req.initiationSource === undefined)
        ) {
          await prepareNativeChatSend(req);
          req = { ...req, interfaceMode: 'canopy' };
        }
        const sentFor = daemonRoute
          ? resolveInvocationWorkOwner({
              projectId: req.projectId,
              worktreeId: req.worktreeId,
            })
          : Promise.resolve(undefined);
        const routed = daemonRoute
          ? await routeChatSendToDaemon(req, {
              localComposer,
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
              findWorkerRoot: (scope, cwd) =>
                findWorkerRoot(scope, cwd, {
                  preserveDisconnect: !!localComposer,
                }),
              resolveCwd: resolveWorktreeCwd,
              approvalRevision: chatTurnApprovalRevision,
              policyTierRevision: chatTurnPolicyTierRevision,
              committedApprovalMode: async (chat) =>
                (
                  await resolveChatTurnApprovalAuthority(chat, {
                    checkAdmission: false,
                    readTab: readDaemonSendTab,
                    preserveDisconnect: !!localComposer,
                  })
                ).chatApprovalMode,
              onPromptHandedOff: (handedOff) => {
                if (workflowSend) {
                  const { projectId, worktreeId, chatId } = handedOff;
                  scheduleChatSummary({
                    projectId,
                    worktreeId,
                    chatId,
                    cwd: workflowSend.cwd,
                    getWindow: accessors.getMainWindow,
                    linkTarget: {
                      page: 'pipelines',
                      kind: 'pipeline-editor',
                      projectId,
                      worktreeId,
                      chatId,
                    },
                    workOwner: Promise.resolve(workflowSend.owner),
                    titleStore: hostedWorkflowTitles,
                  });
                  return;
                }
                scheduleDaemonChatTitle(handedOff, {
                  schedule: scheduleChatSummary,
                  getWindow: accessors.getMainWindow,
                  resolveCwd: resolveWorktreeCwd,
                  isCowork: isCoworkWorkspace,
                  workOwner: sentFor,
                });
              },
              ...workflowSend?.launch,
            })
          : undefined;
        if (routed) return routed;
        if (daemonRoute) throw canopyCapabilityUnavailableError();
        const remoteSender = event
          ? resolveRemoteBridgeSender(event.sender)
          : null;
        let remoteSend = false;
        if (
          remoteSender !== null &&
          !isBotProjectId(req.projectId) &&
          req.projectId !== PIPELINE_EDITOR_PROJECT_ID
        ) {
          validateId(req.projectId, 'projectId');
          validateId(req.worktreeId, 'worktreeId');
          validateId(req.chatId, 'chatId');
          validateId(req.userMessageId, 'userMessageId');
          validateOptionalRepoId(req.selectedRepoId, 'selectedRepoId');
        }
        if (remoteSender !== null) {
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
          releaseRetryHold = holdTransientRetryForPairedSend(req);
          if (!isBotProjectId(req.projectId)) await assertOrdinaryEffort(req);
          assertChatPairingAuthorized(canCommit);
        }
        let prompt: ComposerPrompt;
        if (isPersistentComposerPrompt(req)) {
          validateId(req.chatId, 'chatId');
          validateId(req.userMessageId, 'userMessageId');
          if (remoteSender !== null)
            releaseRetryHold ??= holdTransientRetryForPairedSend(req);
          const tab = await readTabToSend(req);
          const model = await resolveComposerModel(req, tab);
          prompt = await admitCodexPersistentPrompt(
            req,
            req.chatId,
            composerSelection(req, tab, model),
            codexPersistentPromptText(req.text) ?? '',
            event && remoteBridgeHasLegacyEffort(event.sender),
          );
          assertChatPairingAuthorized(canCommit);
        }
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
          req.model !== undefined
        ) {
          const refusal = await decideRemoteSend(req);
          assertChatPairingAuthorized(canCommit);
          if (refusal !== null) return remoteSendRefusalResult(event, refusal);
          remoteSend = true;
        }
        if (
          remoteSender !== null &&
          !(event !== undefined && remoteBridgeIsFullControl(event.sender))
        ) {
          req = await withStoredPendingSystemInstructions(req);
          assertChatPairingAuthorized(canCommit);
        }
        if (remoteSender !== null) {
          req = await withOnlyStoredSession(req);
          assertChatPairingAuthorized(canCommit);
        }
        const mentionRuntime =
          remoteSender !== null && event !== undefined
            ? admitFileMentions(received)
            : null;
        if (mentionRuntime !== null && event !== undefined) {
          req = await withRootRelativeFileReferences(
            req,
            event,
            mentionRuntime,
          );
          assertSendableFileNames(req);
          assertChatPairingAuthorized(canCommit);
        }
        assertSendableFileNames(req, true);
        checkWindowSend(req.userMessageId);
        validateId(req.chatId, 'chatId');
        noteChatDriver(req.chatId, remoteSender);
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
        const sent = req;
        return await answerPairedSend(sent, () =>
          dispatchChatMessageNow(
            event,
            sent,
            undefined,
            canCommit,
            remoteSend,
            undefined,
            prompt,
            botModeOrigins,
            localComposer,
          ),
        );
      } catch (error) {
        const stopped = unsentStopOf(event);
        if (stopped?.fromDevice && isUnreadRefusal(error))
          return await backgroundServiceRefusalResult(event, error, true);
        const saved =
          stopped &&
          !stopped.fromDevice &&
          !isModelGatewayRefusal(error) &&
          !findModelHarnessAssignmentsRefusal(error) &&
          (await saveStoppedSendInTime(
            stopped.request,
            stopped.owner,
            localComposer,
          ));
        if (saved === 'saved') return { disposition: 'already_accepted' };
        if (saved === 'waits') return { disposition: 'dispatched' };
        if (saved === 'pending')
          return {
            disposition: 'already_accepted',
            notice: STOPPED_SEND_PENDING_NOTICE,
            stoppedSave: 'pending',
          };
        if (error instanceof WatcherDeliveryHeldError)
          return {
            watcherDeliveryHeld: {
              outcome: error.outcome,
              reason: error.reason,
            },
          };
        if (error instanceof BotDeviceSendRefusedError && error.saved)
          throw classifyError(
            new Error(error.message),
            'external.service_unavailable',
          );
        if (
          (error instanceof BotStillReplyingError ||
            error instanceof BotDeviceSendRefusedError) &&
          event &&
          resolveRemoteBridgeSender(event.sender) !== null &&
          !remoteBridgeReadsSendRefusal(event.sender)
        )
          throw classifyError(
            new Error(error.message),
            'external.service_unavailable',
          );
        if (localComposer && !stopped && isUnreadRefusal(error))
          localComposer.assertFresh();
        if (
          error instanceof WorkflowChatSendRefusedError ||
          error instanceof BotStillReplyingError ||
          error instanceof BotDeviceSendRefusedError ||
          isModelGatewayRefusal(error)
        )
          return {
            refusedSend: { code: error.code, message: error.message },
          };
        const harnessRefusal = findModelHarnessAssignmentsRefusal(error);
        if (harnessRefusal)
          return modelHarnessAssignmentsRefusalResult(event, harnessRefusal);
        if (error instanceof MessageRefusedBeforeSaveError)
          return messageRefusalResult(event, error);
        const cannotWait = pairedWaitRefusal(error);
        if (cannotWait) return await pairedWaitAnswer(event, req, cannotWait);
        if (isRefusedBeforeSave(error))
          return await backgroundServiceRefusalResult(event, error);
        const refusedSend = savedSendRefusal(error);
        if (refusedSend && event && !isRemoteBridgeSender(event.sender))
          return { refusedSend };
        if (turnCouldNotStart(error))
          throw classifyError(error, 'external.service_unavailable');
        throw error;
      } finally {
        releaseRetryHold?.();
      }
    }),
    {
      beforePreflight: (event, request) =>
        departedComposer(event, request) ? { ownerChanged: true } : undefined,
      isOwnComposerFrame: (event) =>
        isOwnAppWindowMainFrame(event, [
          accessors.getMainWindow(),
          accessors.getAppAdvisorWindow(),
        ]),
      onWorkflowScopeAccessDenied: (error) => {
        const refusal = new WorkflowChatSendRefusedError(error.message);
        return {
          refusedSend: { code: refusal.code, message: refusal.message },
        };
      },
      inWorkflowOrder: (send, request) =>
        isStoppedSendRequest(request)
          ? send()
          : inWorkflowSendOrder(request, send),
    },
  );

  const remoteChatCaller = (event: IpcMainInvokeEvent): boolean =>
    isRemoteBridgeSender(event.sender) ||
    (runtime !== undefined &&
      remoteBridgeOfCaller(runtime.resolveCaller(event)) !== null);
  const assertChatTaskAccess = (
    event: IpcMainInvokeEvent,
    scope: ChatLoadTabsRequest,
  ): void => {
    if (!pairedTaskOpen(scope) && remoteChatCaller(event))
      throw new PairedChatRefusedError();
  };

  registerIpcHandler<
    [ChatContextUsageRequest],
    ChatContextUsageBreakdown | null
  >(IPC_CHANNELS.chatGetContextUsage, async (event, req) => {
    validateId(req.projectId, 'projectId');
    validateId(req.worktreeId, 'worktreeId');
    validateId(req.chatId, 'chatId');
    assertChatTaskAccess(event, req);
    const routed = await readDaemonChatSessionContextUsage(req);
    if (routed) return routed.usage;
    return getContextUsageForSession(req.projectId, req.worktreeId, req.chatId);
  });

  registerIpcHandler<[ChatCancelIpcRequest], ChatCancelResult>(
    IPC_CHANNELS.chatCancel,
    stoppingArrivals(async (event, req, { onNothing, leavesWaiting }) => {
      assertChatTaskAccess(event, req);
      const oneWindow = remoteBridgeIsOneWindow(event.sender);
      const paired = remoteBridgeCommitGuard(event.sender);
      const runningTurnOnly = oneWindow || paired !== undefined;
      const hosted = runningMainHostedTurn(req, { includePending: true });
      const meant =
        hosted &&
        (req.expectedUserMessageId === undefined ||
          hosted.target.userMessageId === req.expectedUserMessageId)
          ? hosted
          : undefined;
      const stopInMain = async (turnId?: string): Promise<ChatCancelResult> => {
        if (runningTurnOnly && meant)
          await answerStopInTime(meant.untilOpened(), () => false);
        if (paired && !paired())
          throw new Error('This session is no longer paired.');
        if (req.expectedUserMessageId !== undefined) {
          validateId(req.projectId, 'projectId');
          validateId(req.worktreeId, 'worktreeId');
          validateId(req.chatId, 'chatId');
          if (runningTurnOnly) {
            const stillAuthorized = paired;
            if (await hasLiveClaudeTerminalTurn(req))
              throw classifyError(
                new Error(
                  'This chat runs in a terminal on the other computer. Stop it there.',
                ),
                'input.not_accepted',
              );
            if (stillAuthorized?.() !== true)
              throw new Error('This session is no longer paired.');
          }
          validateId(req.expectedUserMessageId, 'expectedUserMessageId');
          const stopped = await stopChatForUser(
            req,
            req.expectedUserMessageId,
            runningTurnOnly,
            !runningTurnOnly,
            leavesWaiting,
          );
          return { outcome: stopped ? 'stop_requested' : 'turn_not_active' };
        }
        const resumable = runningTurnOnly
          ? undefined
          : resumableHostedTurn(req, turnId);
        const result = await stopChatForUser(
          req,
          turnId,
          runningTurnOnly,
        ).catch((error: unknown): never => {
          keepHostedResume(resumable);
          throw error;
        });
        return { ...result, ...offerHostedResume(resumable) };
      };
      const onDaemon = resolveChatTurnCancelRoute()() === 'daemon';
      if (onDaemon) assertWritableScope(req.projectId);
      const daemonStop = limitedDaemonStop();
      const hadTurn = onDaemon && hasChatTurnToStop(req);
      if (
        !runningTurnOnly &&
        req.expectedUserMessageId === undefined &&
        req.localStopId !== undefined
      ) {
        validateId(req.localStopId, 'localStopId');
        const retry = retryMainHostedNotice(req, req.localStopId);
        if (retry) return (await retry) ? offerKeptResume(req) : {};
      }
      if (!runningTurnOnly) endDaemonSendWaits(req);
      const stoppedPreparing =
        !runningTurnOnly &&
        stopPreparingWorkflowSend(req, req.expectedUserMessageId) &&
        !isDaemonSendStopped(req);
      const askedWake = hasStoppableWake(req, req.expectedUserMessageId);
      const wakeStop =
        askedWake &&
        onDaemon &&
        !hosted &&
        req.expectedUserMessageId === undefined
          ? stopInMain()
          : undefined;
      void wakeStop?.catch(() => undefined);
      const here =
        meant ||
        (askedWake && !wakeStop) ||
        (!runningTurnOnly &&
          req.expectedUserMessageId !== undefined &&
          (hasMainHostedStopRetry(req, req.expectedUserMessageId) ||
            isMainPromptStarting(req, req.expectedUserMessageId) ||
            isPairedSendPending(req, req.expectedUserMessageId)))
          ? stopInMain()
          : undefined;
      let pairedStop: Promise<void> | undefined;
      if (
        !here &&
        !wakeStop &&
        !runningTurnOnly &&
        req.expectedUserMessageId === undefined
      ) {
        noteMainPromptStop(req, undefined, req.localStopId !== undefined);
        const stopping = stopPendingPairedSends(req);
        pairedStop = stopping && answerStopInTime(stopping, () => false);
        void pairedStop?.catch(() => undefined);
      }
      const stoppingOnDaemon =
        onDaemon && !here
          ? stopDaemonLaunchedTurn(req, {
              caller: () =>
                remoteStopCaller(
                  chatCommandRuntime?.resolveCaller(event),
                  remoteBridgeCommitGuard(event.sender),
                ),
              oneWindow: oneWindowSkipsDaemonStop(
                oneWindow,
                req.expectedUserMessageId,
              ),
              runningTurnOnly: oneWindow,
              onNothing,
              leavesWaiting,
              atPress: wakeStop !== undefined,
              inMain: {
                hasTurn: () => hadTurn && !wakeStop,
                turnId: () =>
                  (runningMainHostedTurn(req) ?? pendingMainHostedTurn(req))
                    ?.target.userMessageId,
                stop: (turnId) => wakeStop ?? stopInMain(turnId),
                holdsChatState: () => getAdmittedChatStateService() !== null,
              },
              remoteStopAuthorized: () =>
                remoteBridgeCommitGuard(event.sender)?.() === true,
              cancelRetry: async (): Promise<void> => {
                assertWritableScope(req.projectId);
                validateId(req.projectId, 'projectId');
                validateId(req.worktreeId, 'worktreeId');
                validateId(req.chatId, 'chatId');
                await daemonStop
                  .cancelRetry(req)
                  .catch((error: unknown) =>
                    logMainProcessWarn(
                      '[chat-stop] Daemon retry cancel failed',
                      error,
                    ),
                  );
              },
              stopRetry: daemonStop.stopRetry,
              stop: daemonStop.stop,
            })
          : undefined;
      if (!onDaemon) return here ?? stopInMain();
      let stopped: ChatCancelResult | undefined;
      let stoppingInMain: Promise<ChatCancelResult> | undefined;
      let endedHold = false;
      try {
        if (wakeStop) {
          const [answer, daemon] = await Promise.allSettled([
            wakeStop,
            stoppingOnDaemon,
          ]);
          if (daemon.status === 'rejected') throw daemon.reason;
          if (answer.status === 'rejected') throw answer.reason;
          stopped = { ...answer.value, ...daemon.value };
        } else
          stopped = await (here ?? stoppingOnDaemon)?.catch(
            (error: unknown) => {
              if (!stoppedPreparing) throw error;
              return undefined;
            },
          );
        if (
          stoppedPreparing &&
          (!stopped || stopped.outcome === 'turn_not_active')
        )
          stopped =
            req.expectedUserMessageId === undefined
              ? {}
              : { outcome: 'stop_requested' };
        if (!stopped) {
          stoppingInMain = stopInMain();
          stopped = await (hadTurn
            ? stoppingInMain
            : stoppingInMain.catch(() => undefined));
        }
        if (pairedStop) {
          await pairedStop;
          if (!stopped || stopped.outcome === 'turn_not_active') stopped = {};
        }
      } finally {
        endedHold = await endSignInHoldForStop(req, {
          caller: chatCommandRuntime?.resolveCaller(event),
          oneWindow: runningTurnOnly,
        });
      }
      return stopped ?? (endedHold || !stoppingInMain ? {} : stoppingInMain);
    }),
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
    if (
      !isChatStateConstructionAdmitted() &&
      getStoppedTurnResumeService().openOffer(req) === req.userMessageId &&
      !remoteChatCaller(event)
    )
      return resumeHostedTurn(req);
    const routed = await resumeDaemonStoppedChatTurn(req);
    if (routed) return routed;
    throw canopyCapabilityUnavailableError();
  });

  const queueCommandDispatchFor = (
    event: IpcMainInvokeEvent | undefined,
    dispatch: CanonicalChatCommandDispatch,
    refuseUnapplied = true,
    edit?: { composerOwner?: number },
  ): QueueCommandDispatch => {
    const canCommit = captureRemotePairingGuard(event);
    if (!canCommit && !edit) return dispatch;
    const { composerOwner } = edit ?? {};
    const owns = (): boolean =>
      composerOwner === getWorkspaceContextService().identityGeneration();
    return async (command, own) => {
      if (!canCommit && !owns())
        throw new Error('The sending account changed.');
      const result = canCommit
        ? await dispatch(command, {
            canCommitSend: canCommit,
            ...(event && remoteBridgeHasLegacyEffort(event.sender)
              ? { legacyCodexEffort: true }
              : {}),
            remoteInput: true,
            ...(event && remoteBridgeIsOneWindow(event.sender)
              ? { queueLiveRowsOnly: true as const }
              : {}),
            ...(event ? remoteSenderLabelOption(event.sender) : {}),
            ...(event ? remoteHoldOwnerOption(event.sender) : {}),
          })
        : await withWindowSend(command.commandId, owns, () =>
            dispatch(command, own),
          );
      if ('ownerChanged' in result)
        throw new Error('The sending account changed.');
      if (result.outcome === 'rejected' && canCommit && !canCommit())
        throw new ChatSendAuthorizationRevokedError();
      if (
        refuseUnapplied &&
        result.outcome === 'rejected' &&
        (result.reason === LEGACY_PERSISTENT_EFFORT_REFUSAL ||
          isCreditHeldPressRefusal(result.reason))
      )
        throw classifyError(new Error(result.reason), 'input.not_accepted');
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

  registerIpcHandler<[ChatQueueEditRequest & { composerOwner?: number }], void>(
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
        queueCommandDispatchFor(
          event,
          dispatchCanonicalChatQueueUpdate,
          true,
          request,
        ),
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
      if (releaseHold !== undefined && captureRemotePairingGuard(event))
        throw new Error('Only this computer can send a held message.');
      const dispatch: QueueCommandDispatch =
        releaseHold === true
          ? (command) =>
              dispatchCanonicalChatQueueForce(command, { releaseHold })
          : queueCommandDispatchFor(event, dispatchCanonicalChatQueueForce);
      let result: ChatCommandResult | undefined;
      await projectQueueForce(
        forced,
        async (command): Promise<ChatCommandResult> =>
          (result = await dispatch(command)),
      );
      if (isCreditHeldPressRefusal(result?.reason))
        throw classifyError(new Error(result?.reason), 'input.not_accepted');
      if (
        releaseHold === true &&
        result !== undefined &&
        result.outcome !== 'applied' &&
        result.outcome !== 'already_applied' &&
        !waitsForDesktopApp(result)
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
      await projectQueueEditLock(
        request,
        queueCommandDispatchFor(event, dispatchCanonicalChatQueueUpdate, false),
      );
    },
  );

  registerIpcHandler<[ChatQueueSnapshotRequest], ChatQueueUpdatedEvent[]>(
    IPC_CHANNELS.chatQueueGetSnapshot,
    async (event, request) => {
      validateId(request.projectId, 'projectId');
      validateId(request.worktreeId, 'worktreeId');
      const runtime = chatCommandRuntime;
      return readQueueFor(
        event.sender,
        request,
        runtime
          ? (): CanopyCallerDescriptor => runtime.resolveCaller(event)
          : undefined,
        async () => {
          const routed = await readDaemonChatQueueSnapshot(request);
          if (routed) return routed;
          throw canopyCapabilityUnavailableError();
        },
      );
    },
  );

  registerIpcHandler<[ChatCancelRequest], void>(
    IPC_CHANNELS.chatTransientRetryCancel,
    async (event, req) => {
      assertChatTaskAccess(event, req);
      assertWritableScope(req.projectId);
      validateId(req.projectId, 'projectId');
      validateId(req.worktreeId, 'worktreeId');
      validateId(req.chatId, 'chatId');
      const target = {
        projectId: req.projectId,
        worktreeId: req.worktreeId,
        chatId: req.chatId,
      };
      if (await cancelDaemonChatTransientRetry(target)) return;
      throw canopyCapabilityUnavailableError();
    },
  );

  registerIpcHandler<[], TransientRetryStateSnapshotEntry[]>(
    IPC_CHANNELS.chatTransientRetryGetSnapshot,
    async (event) => {
      const remote = remoteChatCaller(event);
      const retries = await readDaemonChatTransientRetrySnapshot();
      if (!retries) throw canopyCapabilityUnavailableError();
      return remote ? retries.filter(pairedTaskOpen) : retries;
    },
  );

  registerIpcHandler<
    [PreparePlanFileSystemInstructionRequest],
    PreparePlanFileSystemInstructionResponse
  >(IPC_CHANNELS.chatPreparePlanFileSystemInstruction, async (event, req) => {
    const canWrite = remoteBridgeCommitGuard(event.sender);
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
    const instruction = await buildPlanFileSystemInstruction({
      ...req,
      canWrite,
    });
    return instruction ? { instruction } : {};
  });

  registerIpcHandler<[ChatResetToPointRequest], ChatResetToPointResponse>(
    IPC_CHANNELS.chatResetToPoint,
    async (event, req) => {
      const assertCanRemove = remoteBridgeRemovalCheck(event.sender);
      assertWritableScope(req.projectId);
      validateId(req.projectId, 'projectId');
      validateId(req.worktreeId, 'worktreeId');
      validateId(req.chatId, 'chatId');
      validateId(req.userMessageId, 'userMessageId');
      assertCanRemove?.();
      const routed = await resetDaemonChatToPoint<PersistedChatTab>(
        req,
        assertCanRemove && { assertCanRemove },
      );
      if (routed) return routed;
      assertCanRemove?.();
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
        ...(assertCanRemove && { assertCanRemove }),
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
    async (event, req) => {
      validateId(req.projectId, 'projectId');
      validateId(req.worktreeId, 'worktreeId');
      assertChatTaskAccess(event, req);
      const routed = await readDaemonChatActiveSessions(req);
      if (routed) return routed;
      throw canopyCapabilityUnavailableError();
    },
  );

  registerIpcHandler<
    [GenerateHandoffSummaryRequest],
    GenerateHandoffSummaryResponse
  >(IPC_CHANNELS.chatGenerateHandoffSummary, async (event, req) => {
    const stillPaired = remoteBridgeCommitGuard(event.sender);
    validateId(req.projectId, 'projectId');
    validateId(req.worktreeId, 'worktreeId');
    if (req.chatId !== undefined) {
      validateId(req.chatId, 'chatId');
    }
    let workOwnerPromise:
      | ReturnType<typeof resolveSessionWorkOwner>
      | undefined;
    if (req.chatId) {
      const sourceSession = {
        projectId: req.projectId,
        worktreeId: req.worktreeId,
        chatId: req.chatId,
      };
      captureSessionWorkOwner(sourceSession);
      workOwnerPromise = resolveSessionWorkOwner(sourceSession);
    }
    const preferences = await readPreferencesFile();
    const resolvedModel = resolveHandoffSummaryModel(
      req.useDefaultModel,
      preferences.handoffSummaryModel,
    );
    if ('refusal' in resolvedModel) return resolvedModel.refusal;
    const { model } = resolvedModel;
    const thinkingLevel = preferences.handoffSummaryThinkingLevel ?? 'off';
    const modelConfig = resolveProviderModelConfig(
      'codex',
      { thinkingLevel },
      preferences.providerModelConfigDefaults,
    );
    const kind = readHandoffSummaryKind(req.kind);
    const resolvedWorkOwner = workOwnerPromise
      ? await workOwnerPromise
      : undefined;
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
      const outcome = await routeChatHandoffSummaryToDaemon({
        request: req,
        model,
        kind,
        ...(workOwnerPromise !== undefined && {
          workOwner: resolvedWorkOwner ?? null,
        }),
        ...(stillPaired !== undefined && { stillPaired }),
        onProxyFallback: async (deferred) => {
          await guardBotEntry(req.projectId);
          assertChatPairingAuthorized(stillPaired);
          const cwd = resolveWorktreeCwd(req.projectId, req.worktreeId);
          return generateHandoffSummary(deferred.conversationText, {
            model: deferred.model,
            canStart: stillPaired,
            thinkingLevel: deferred.thinkingLevel,
            ...(deferred.modelConfig !== undefined && {
              modelConfig: {
                ...deferred.modelConfig,
                thinkingLevel: deferred.thinkingLevel,
              },
            }),
            cwd,
            workspaceId: req.projectId,
            ...(workOwnerPromise !== undefined && {
              workOwner: resolvedWorkOwner ?? null,
            }),
            observabilityTaskKey: taskKey,
          });
        },
      });
      const unavailable = outcome.response.modelUnavailable;
      if (unavailable) {
        getExecutionObservabilityIngest().finalizeObservedTask(
          taskKey,
          'failure',
          new HandoffModelUnavailableError(
            unavailable.model,
            unavailable.reason,
          ).message,
        );
        return outcome.response;
      }
      getExecutionObservabilityIngest().finalizeObservedTask(
        taskKey,
        'success',
        undefined,
        outcome.usage,
      );
      return outcome.response;
    } catch (error) {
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
    async (event, req) => {
      if (remoteBridgeCommitGuard(event.sender))
        throw new Error(
          "Another computer can't change which provider session this chat resumes.",
        );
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
      const modelConfig = buildModelConfigInput(req.modelConfig, {
        codexFastModeEnabled: req.codexFastModeEnabled,
      });
      const forkedThreadId = await forkCodexThreadIntoChat({
        projectId: req.projectId,
        worktreeId: req.worktreeId,
        chatId: req.chatId,
        ...(req.selectedRepoId ? { selectedRepoId: req.selectedRepoId } : {}),
        sourceThreadId: req.sourceThreadId,
        ...(modelConfig ? { modelConfig } : {}),
      });
      return { forkedThreadId };
    },
  );

  trackSettledChatQuestions();
  const respondOnDaemon = (
    event: IpcMainInvokeEvent,
    options: ReturnType<typeof remoteQuestionOptions>,
    requestId: string,
    answers?: McpAnswerUserRequest['answers'],
  ): Promise<true | null> => {
    const interest = recordedChatInterest(event.sender);
    const asked = {
      requestId,
      ...(answers && { answers }),
      chats: interest ? [...interest.focused, ...interest.warm] : [],
    };
    return respondDaemonChatQuestion({
      ...asked,
      settlePaired: async () => {
        const { settlePairedQuestionByRequestId } =
          await import('../canopy-runtime/daemon-paired-question-answer');
        await settlePairedQuestionByRequestId(
          asked,
          chatCommandRuntime?.resolveCaller(event),
          options,
        );
      },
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

  registerIpcHandler<[PlanModeToggleRequest], void>(
    IPC_CHANNELS.planModeToggle,
    async (event, req) => {
      assertWritableScope(req.projectId);
      await updateChatSettingsThroughCore(
        req,
        { planMode: req.enabled },
        event && remoteBridgeCommitGuard(event.sender),
      );
    },
  );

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
    const isDowngrade =
      (currentAuthorityMode === undefined && req.mode === 'ask') ||
      (currentAuthorityMode !== undefined &&
        (restrictsCurrentAuthority ||
          (cancelsPendingEscalation && !widensCurrentAuthority)));
    const hook = holdQueuedHookChatForApproval(req, liveMode);
    const transitionGeneration = beginApprovalModeTransition(
      req.projectId,
      req.worktreeId,
      req.chatId,
      req.mode,
    );

    const waitingHook = typeof hook === 'object' ? hook : undefined;
    if (waitingHook) options?.onQueued?.(waitingHook.settlement);
    const savesChat = !waitingHook || waitingHook.chatMayExist;
    const isCurrent = (): boolean =>
      isApprovalModeTransitionCurrent(
        req.projectId,
        req.worktreeId,
        req.chatId,
        transitionGeneration,
      );
    if (isDowngrade) {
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
            ? destroySession(req.projectId, req.worktreeId, req.chatId, {
                retainDelegations: true,
              })
            : session.setApprovalMode(req.mode).catch(async (error) => {
                try {
                  await destroySession(
                    req.projectId,
                    req.worktreeId,
                    req.chatId,
                    { retainDelegations: true },
                  );
                } catch {
                  throw error;
                }
              })
          : Promise.resolve(),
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
            if (savesChat)
              await commitCanonicalApprovalMode(
                req.projectId,
                req.worktreeId,
                req.chatId,
                req.mode,
                hook === 'starting',
              );
            if (waitingHook) {
              await updateQueuedHookChatApprovalMode(req, {
                canSave: isCurrent,
              });
              if (!isCurrent()) {
                options?.onAbandoned?.();
                return;
              }
            }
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
            if (waitingHook) await waitingHook.release();
          }
        },
      );
    }

    const endTransition = (): void =>
      endApprovalModeTransition(
        req.projectId,
        req.worktreeId,
        req.chatId,
        transitionGeneration,
      );
    const withHookRelease = (
      apply: () => Promise<void>,
    ): (() => Promise<void>) =>
      waitingHook
        ? () =>
            apply().finally(() => {
              endTransition();
              return waitingHook.release();
            })
        : apply;

    return withApprovalModeOperation(
      req.projectId,
      req.worktreeId,
      req.chatId,
      withHookRelease(async () => {
        if (!isCurrent()) {
          options?.onAbandoned?.();
          return;
        }
        let serializedPreviousMode = clampToLiveApprovalMode(
          req.projectId,
          req.worktreeId,
          req.chatId,
          waitingHook?.confirmedMode,
        );
        if (serializedPreviousMode === undefined) {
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
        if (!isCurrent()) {
          options?.onAbandoned?.();
          return;
        }
        const isEscalation =
          serializedPreviousMode === undefined
            ? req.mode !== 'ask'
            : isApprovalModeDowngrade(req.mode, serializedPreviousMode);
        const pairingRevoked = (): boolean =>
          isEscalation &&
          options?.commitGuard !== undefined &&
          !options.commitGuard();
        if (pairingRevoked()) {
          options?.onAbandoned?.();
          return;
        }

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
        try {
          if (waitingHook) await checkWaitingHookScope(req);
          if (savesChat)
            await commitCanonicalApprovalMode(
              req.projectId,
              req.worktreeId,
              req.chatId,
              req.mode,
              hook === 'starting',
            );
        } catch (error) {
          if (isEscalation && savesChat) {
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
            ).catch(() => undefined);
          }
          throw error;
        }
        let queueWriteStarted = false;
        const restoreSavedModeAfterOvertaken = async (): Promise<void> => {
          options?.onAbandoned?.();
          if (!isEscalation) return;
          const savedMode = serializedPreviousMode ?? 'ask';
          const mode =
            clampToLiveApprovalMode(
              req.projectId,
              req.worktreeId,
              req.chatId,
              savedMode,
            ) ?? savedMode;
          if (waitingHook) {
            if (queueWriteStarted)
              await updateQueuedHookChatApprovalMode(
                { ...req, mode },
                { rollback: true },
              );
          }
          if (savesChat)
            await commitCanonicalApprovalMode(
              req.projectId,
              req.worktreeId,
              req.chatId,
              mode,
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
        let pairingEnded = false;
        const requirePairing = (): void => {
          if (!pairingEnded && !pairingRevoked()) return;
          options?.onAbandoned?.();
          throw new Error(
            'Remote pairing ended before the approval mode change applied',
          );
        };
        try {
          requirePairing();
          if (waitingHook) {
            if (!isCurrent()) {
              await restoreSavedModeAfterOvertaken();
              return;
            }
            await updateQueuedHookChatApprovalMode(req, {
              canSave: () => {
                pairingEnded = pairingRevoked();
                queueWriteStarted = isCurrent() && !pairingEnded;
                return queueWriteStarted;
              },
              acceptsWidening: () => isCurrent() && !pairingRevoked(),
              onNotSent: () => {
                queueWriteStarted = false;
              },
            });
            requirePairing();
          }
          if (session) {
            if (!isCurrent()) {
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
              await session.setApprovalMode(req.mode, () => !pairingRevoked());
              sessionModeUpdated = true;
            }
          }
          if (!isCurrent()) {
            if (sessionModeUpdated) {
              await reapplyCurrentRestriction();
            }
            await restoreSavedModeAfterOvertaken();
            return;
          }
          requirePairing();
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
          if (!isCurrent()) {
            try {
              await reapplyCurrentRestriction();
            } finally {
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
            setLiveApprovalMode(
              req.projectId,
              req.worktreeId,
              req.chatId,
              rollbackMode,
            );
            await Promise.allSettled([
              ...(queueWriteStarted
                ? [
                    updateQueuedHookChatApprovalMode(
                      {
                        ...req,
                        mode: rollbackMode,
                      },
                      { rollback: true },
                    ),
                  ]
                : []),
              ...(session && sessionModeUpdated
                ? [session.setApprovalMode(rollbackMode)]
                : []),
              getClaudeTerminalSessionService().setApprovalMode(
                req.projectId,
                req.worktreeId,
                req.chatId,
                rollbackMode,
              ),
              savesChat &&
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
        if (!isCurrent()) {
          if (sessionModeUpdated) {
            await reapplyCurrentRestriction();
          }
          return;
        }
        if (isEscalation) {
          await reevaluatePendingApprovalsForChat(
            req.projectId,
            req.worktreeId,
            req.chatId,
            req.mode,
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
        endTransition();
      }),
    ).finally(endTransition);
  });

  registerIpcHandler<[CodexFastModeToggleRequest], void>(
    IPC_CHANNELS.chatCodexFastModeToggle,
    async (event, req) => {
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
      await updateChatSettingsThroughCore(
        req,
        { modelConfig: { speed, fastMode: codexSpeedFastMode(speed) } },
        event && remoteBridgeCommitGuard(event.sender),
        event && remoteBridgeHasLegacyEffort(event.sender),
      );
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
  >(IPC_CHANNELS.chatUpdatePlugins, async (event, req) => {
    assertWritableScope(req.projectId);
    validateId(req.projectId, 'projectId');
    validateId(req.worktreeId, 'worktreeId');
    validateId(req.chatId, 'chatId');
    const canCommitSettings = remoteBridgeCommitGuard(event.sender);
    const paired = canCommitSettings ? { canCommitSettings } : {};
    const saved = await updateDaemonChatPlugins(req, {
      remote: resolveRemoteBridgeSender(event.sender) !== null,
      ...paired,
    });
    if (saved) return saved;
    throw canopyCapabilityUnavailableError();
  });

  registerIpcHandler<
    [DeferredToolsReloadCancelRequest],
    Promise<DeferredToolsReloadAck>
  >(IPC_CHANNELS.chatDeferredToolsReloadCancel, async (event, req) => {
    assertChatTaskAccess(event, req.scope);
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
