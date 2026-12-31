import { HOOK_CHAT_FEATURE } from '../canopy-runtime/daemon-chat-seed-trust';
import type { LocalComposerPress } from '../canopy-runtime/local-composer-press';
import type { CodexSpeedRouteFacts } from '@canopy/execution-engine/lib/codex-speed-availability';
import { readCodexSpeedCatalog } from '../model-routing/codex-account-models';
import { predictCodexSpeedRouteFacts } from '@canopy/core-runtime/node/agent/providers/codex';
import { resolveChatMessagingRoute } from '../canopy-runtime/daemon-chat-messaging-route';
import { canopyCapabilityUnavailableError } from '@canopy/core-runtime/runtime/errors';
import {
  daemonHostChatFeatureOf,
  daemonHostSendUnwired,
  daemonRemoteHostSendUnwired,
  mainHostedHostSend,
  servePinnedUsageResume,
  takesStoredInstructions,
  type DaemonHostChatFeature,
  type DaemonHostChatInitiator,
} from '../canopy-runtime/daemon-host-chat-send';
import {
  mainHostedRetries,
  retrySendOf,
  withoutEmptyBotOrigins,
} from '../canopy-runtime/main-hosted-retries';
import { chatTabMessageCount } from '@canopy/core-runtime/node/chat/state/services/chat-event-projection';
import type { ReusableChatFacts } from '../project-discovery/runtime-state';
import { TaskChatSettingsUnservedError } from '@canopy/core-runtime/node/chat/host/turn-edges/discovery-errors';
import { isPlanFileWrite } from '@canopy/protocol/plan-tool-input';
import {
  daemonPlanSummaryFields,
  readWaitingPlansForSummary,
  type DaemonPlanSummaryFields,
} from '../canopy-runtime/daemon-chat-plan-review-list';
import { latchFirstTaskSubmitted } from '../notifications/campaigns/activation-signals';
import { type AutoResumeMetadata } from '@canopy/protocol/remote-control/shell';
import { hasChatContinuationSession } from '@canopy/desktop-shared/lib/chat-model-selection';
import { collectTurnFiles } from '@canopy/desktop-shared/lib/turn-files';
import {
  mergeToolResults,
  reorderMessagesForDisplay,
} from '@canopy/desktop-shared/lib/message-transforms';
import {
  revalidateAgentSenderRequest,
  withAgentSenderAuthority,
} from '../agent-messaging/sender-context';
import { hasPendingApprovalForChat } from '../approvals/pending-approvals';
import {
  stageTerminalPresentationTurn,
  cancelTerminalPresentationTurn,
  presentationChatKey,
} from '@canopy/desktop-shared/node/lib/presentation-state';
import { CHAT_CUSTOM_TITLE_MAX_LENGTH } from '@canopy/protocol';
import { inputDeliveryViews } from '@canopy/desktop-shared/chat-input-delivery';
import { getSession as getInputSession } from '@canopy/core-runtime/node/agent/session';
import { randomUUID } from 'node:crypto';
import type { BrowserWindow } from 'electron';
import { BRAND } from '@canopy/brand/current';
import type {
  AgentModelConfig,
  AgentProviderType,
  ApprovalMode,
  ApprovalRule,
  ChatCancelRequest,
  ChatInterfaceMode,
  ChatModel,
  ChatQueueTarget,
  ChatSendMessageRequest,
  ChatTabPluginSelections,
  ClaudeTerminalScheduledPromptEvent,
  PersistedChatMessage,
  PersistedPendingQuestion,
  PersistedChatTab,
  HostRemoteControlChatSendPayload,
  RemoteControlChatSummaryEntity,
  RemoteControlChatSummaryPluginSelections,
  RemoteControlChatTabPluginSelections,
  RemoteControlChatTurnGroup,
} from '@canopy/desktop-shared/types';
import {
  BOT_PRIMARY_SCOPE_ID,
  botIdForProjectId,
  isBotProjectId,
} from '@canopy/protocol/chat-targets';
import { isBotModesEnabled } from '../bots/bot-modes-rollout';
import { type AgentSentInfo } from '@canopy/protocol/remote-control/shell/external-agent-sender';
import type { AppAdvisorToolRuntimeSurfaces } from '../app-advisor/runtime';
import {
  APP_ADVISOR_PROJECT_ID,
  PIPELINE_EDITOR_PROJECT_ID,
  APP_ADVISOR_WORKTREE_ID,
  IPC_CHANNELS,
  getExecutionHarnessForModel,
  getModelDisplayName,
  getModelSource,
  getProviderForModel,
  resolveModelAlias,
  hasHydratedGatewayCatalog,
  hasHydratedModelRegistry,
  isChatAttachmentPromptKind,
  isTerminalBackedInterfaceMode,
  normalizeAgentModelConfig,
  isPipelineEditorChatScope,
} from '@canopy/desktop-shared/types';
import { REMOTE_CONTROL_LABEL } from '@canopy/protocol';
import { resolvePersonalGatewaySendRoute } from '../agents/no-billing-source-refusal';
import { resolveFreshPinHarness } from '../models/fresh-pin-harness';
import type { RemoteControlChatScheduledMessages } from '@canopy/protocol/remote-control/shell';
import { resolveClaudeForkResumePoint } from '@canopy/desktop-shared/lib/claude-fork-resume-point';
import { readCodexSpeedRecord } from '@canopy/execution-engine/lib/codex-speed';
import { getRemoteControlChatToolFamily } from '@canopy/desktop-shared/lib/remote-control-tool-family';
import { normalizePluginSelections } from '@canopy/execution-engine/lib/plugin-selections-normalization';
import { isUsageInitiationSource } from '@canopy/desktop-shared/lib/turn-utils';
import { summaryTurnActive } from '@canopy/agent-transcript/lib/background-work';
import { runningHarnessOf } from '@canopy/agent-transcript/lib/leftover-harness';
import {
  narrowApprovalMode,
  narrowSessionApprovalRules,
} from '@canopy/desktop-shared/lib/send-approval-narrowing';
import { isModelBlockedByStoredPolicy } from '../lib/model-policy-state';
import { stopAskedWakes } from '../lib/hosted-wake-turn';
import { memoryHoldSharedBeforeSend } from '../canopy-runtime/shared-memory-hold';
import { assertTurnModelGatewayRoute } from '../lib/model-gateway-turn';
import {
  assertBackgroundServiceReachable,
  isDisconnectedChatRead,
  isRefusedBeforeSave,
} from '../agent-runs/background-service-refusal';
import {
  prepareSessionWorkOwner,
  resolveAiCreditsScopeOwner,
  resolveSessionWorkOwner,
} from '../agents/work-owner';
import { previewAccountProxySessionRoute } from '../account-proxy/routing';
import {
  assertTurnAuthDependencies,
  type TurnAuthPreflightTarget,
} from '../lib/auth-preflight';
import {
  noteSendCreditsRefusal,
  resolveSendBillingRefusal,
  SendCreditsRefusedError,
} from '../lib/send-billing-refusal';
import type { WorkOwner } from '@canopy/protocol/llm-gateway';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import type {
  CoreChatTurnComposerBilling,
  VoiceBridgeIdentity,
} from '@canopy/protocol/canopy-core';
import type { ChatSendMessageResult } from '@canopy/desktop-shared/types';
import type { AgentSession } from '@canopy/core-runtime/node/agent/session';
import { deferredToolsReloadCoordinator } from '../deferred-tools/reload-coordinator';
import { typedChatDaemonError } from '../canopy-runtime/daemon-chat-session';
import {
  claimWorktreeGitSetup,
  waitForWorktreeGitSetup,
} from '../lib/worktree-git-setup';
import {
  closedSendError,
  closeMainHostedTurn,
  forgetMainHostedTurn,
  pendingMainHostedTurn,
  queueHostMessage,
  type MainHostedTurnClaimFields,
  isMainHostedForwardRoute,
  isMainHostedPromptSent,
  isRetryableForwardError,
  mainHostedTerminalInput,
  MainHostedDeliveryUnknownError,
  MainHostedForwardAbortedError,
  MainHostedPromptNotSentError,
  mainHostedTurnFor,
  mainHostedTurnsAvailable,
  mainHostedUnserved,
  retryMainHostedStop,
  openMainHostedTurn,
  runningHostedWakeAfter,
  runningMainHostedTurn,
  unsentMainHostedPrompt,
  MainHostedSendStoppedError,
  type MainHostedClaim,
  type MainHostedTurn,
} from '../canopy-runtime/daemon-chat-provider-event-route';
import { sendPairedMessage } from '../canopy-runtime/main-hosted-waiting-sends';
import { answerStopInTime } from '../canopy-runtime/daemon-chat-main-hosted-input-route';
import {
  isMainPromptStopped,
  noteMainPromptStop,
} from './main-prompt-stop-watch';
import { noteSendStoppable } from '../canopy-runtime/arriving-sends';
import { stopRunningSecretCommands } from '@canopy/desktop-shared/node/lib/running-secret-commands';
import {
  isAutomationSend,
  pendingAgentSendIn,
  stopPendingAgentSend,
  stopPendingPairedSends,
  withoutAutomationSendFacts,
} from '../canopy-runtime/agent-chat-send-attempt';
import {
  isBotHandOff,
  withoutStaleHarness,
  type OfferedMove,
} from '../canopy-runtime/chat-send-route-facts';
import {
  initiatingBridge,
  isChatTurnBusy,
  isMainHostedSendQueued,
  isMainHostedSendUnsettled,
} from '../canopy-runtime/daemon-chat-main-hosted-bridge';
import { runsOffersOf } from '../canopy-runtime/daemon-chat-main-hosted-offer-wire';
import { pairedSendsWait } from '../canopy-runtime/daemon-chat-main-hosted-peer';
import { planSendAttemptOf } from '../canopy-runtime/plan-send-attempt';
import {
  accountProxyUnwired,
  agentSenderOf,
  daemonCarriesWhole,
  mainHostedFollowUp,
  queuedOnAuto,
} from '../canopy-runtime/daemon-chat-send-launch';
import type { UnsentStop } from '../canopy-runtime/unsent-stops';
import {
  heldSendAnswer,
  isStoppedSendHeld,
} from '../canopy-runtime/stopped-send-ends';
import {
  answeredToolsPermission,
  isChatTabFieldRead,
  refuseUnreadTabFields,
  unreadPluginSelections,
} from '../canopy-runtime/daemon-chat-tab-fields';
import { isAutomationRunInput } from '../agent-messaging/automation-run-source';
import { noteHostedAutomationTurn } from './hosted-automation-turn';
import { refusesStagedLocalFiles } from '../canopy-runtime/staged-opening-files';
import { checkedWorkOwner } from '../canopy-runtime/daemon-turn-credentials';
import { watcherSendOf } from './chat-needs-main';
import { takeStatedBilling } from './main-hosted-billing';
import {
  assertPluginsSaved,
  checkMainHostedSend,
} from './main-hosted-send-checks';
import {
  asNamedBySender,
  withStoredChoices,
  withStoredInstructions,
} from '../lib/stored-send-settings';
import { pinnedResumeRefusal } from './pinned-usage-resume';
import { accountRefusalOfInAppToolSignInResume } from '../canopy-runtime/own-usage-resume';
import { sendRetryThroughDaemon } from './automatic-retry-daemon';
import { sendPinnedResumeThroughDaemon } from './pinned-usage-resume-daemon';
import {
  readServedChatDispatch,
  type ServedChatReadOptions,
  withServedSettings,
} from './served-chat-dispatch';
import { withinStopDeadline } from '../lib/main-hosted-stop-deadline';
import {
  AGENT_STILL_STOPPING,
  AGENT_STOPPING_REASON,
  isAgentStopping,
  noteStoppingAgent,
} from '../canopy-runtime/main-hosted-stopping-agents';
import { refusalFor } from '../lib/chat-send-refusals';
import { TurnDispatchTiming } from '../lib/turn-dispatch-timing';
import { stopMainHostedTurn } from '../lib/chat-turn-cancel';
import { validateId, validateOptionalRepoId } from '../lib/validation';
import { parseChatActivePlanContext } from '../lib/active-plan-instruction';
import {
  withMainHostedChatReads,
  readChatTabsFile,
  readChatTranscript,
} from '../lib/chat-tabs-reader';
import { readChatArchivesFile } from '../lib/chat-archives';
import { chatLastMessageRole } from '../lib/chat-last-message-role';
import {
  daemonChatQueue,
  daemonChatTurnActive,
  readSessionChatScope,
  sessionChatBackgroundTasks,
  type SessionDaemonChatScope,
} from './session-chat-scope-reads';
import {
  chatStateConstructionRefusal,
  isChatStateConstructionAdmitted,
} from './chat-state-construction-gate';
import {
  isDaemonChatTerminalDriven,
  readDaemonApprovalChat,
} from './agent-chat-admission-reads';
import { appSenderOf, type AppSender } from '../lib/app-sender-gaps';
import { storedRouteFacts } from '../lib/stored-send-settings';
import {
  isTerminalBackedClaudeTab,
  persistedTabProvider,
} from '../lib/terminal-driven-chat';
import { MessageRefusedBeforeSaveError } from '../lib/message-refusal';
import { clearUsageLimitedChat } from '../lib/usage-limited-chats-registry';
import { sendToWindow, sendToWindowDetailed } from '../lib/window-send';
import { peekRemoteControlProviderAvailability } from '../auth/provider-auth-state';
import { buildProjectedModelCatalog } from '../remote-projection/model-catalog-projection';
import { isDesktopModelRoutingSupported } from '../remote-projection/worktree-new-task-controls';
import { REMOTE_CONTROL_CHAT_TRANSCRIPT_MESSAGE_LIMIT } from './chat-transcript-projector';
import { buildAutomationInfoMessage } from './automation-info-message';
import {
  checkWatcherDeliveryIngress,
  WatcherDeliveryHeldError,
} from '../services/active-chat-input';
import {
  getEffectiveClaudeChatInterfaceMode,
  getPersistedClaudeChatInterfaceMode,
} from '../lib/claude-tui-chats';
import { cancelTransientRetryForChat } from '../lib/transient-error-retry-service';
import { isCoworkWorkspace } from '../lib/workspace-registry';
import { listWorkEntryIds } from '../lib/cowork-work-entries';
import { mapWithConcurrency } from '../lib/concurrency';
import { queuedMessageWaitingFields } from './chat-queue-service';
import { projectRemoteControlQuestionStates } from '../lib/remote-control-question-states';
import { projectRemoteControlLastTurnEnd } from '../lib/remote-control-turn-end';
import { assertNotSplitLocked } from './split-lock-service';
import {
  forgetTerminalHandover,
  noteTerminalHandover,
} from './terminal-handovers';
import { liveSessionSettingsOverlay } from '../lib/turn-session-reuse';
import {
  resolveWorktreeCwd,
  resolveWorktreeTargetIds,
} from '../lib/resolve-worktree';
import { resolvePersistedApprovalMode } from '../lib/approval-mode-resolution';
import { clampToLiveApprovalMode } from '../approvals/live-approval-modes';
import {
  getActiveSessionInfos,
  getSessionExecutionHarness,
  suppressCodexAuthenticationRecovery,
  turnAccountResolution,
  type AutomationTurnFacts,
} from '@canopy/core-runtime/node/agent/session';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { getChatStateService } from './chat-state-service';
import {
  assertChatPairingAuthorized,
  TerminalDeliveryRefusedError,
  type AuthorizedChatDispatch,
  type ChatPairingCheck,
  type ChatSendBeforeCommitCheck,
} from './chat-dispatch-authorization';
import { assertChatScopeAcceptsTurns } from '../lib/retired-chat-scope-guard';
import {
  serviceBusySend,
  whileSendIsWanted,
} from '../canopy-runtime/service-overload-repeat';
import { unrunMessageRefusal } from '../lib/unrun-message-refusal';
import {
  billedProviderFor,
  effectiveTabAiCreditsRouting,
} from '../agents/effective-ai-credits-routing';

export interface ChatServiceOptions {
  sender?: AppSender;
  admissionSignal?: AbortSignal;
  requiredAccountProxyConnectionId?: string;
  onTurnAccepted?: (sessionDisposed?: boolean) => void;
  executionContext?: string;
  startsNewSession?: true;
  unstoredInstructionIds?: readonly string[];
  getWindow?: () => BrowserWindow | null;
  preserveTransientRetry?: boolean;
  preserveUsageLimitRegistry?: boolean;
  appAdvisorSurfaces?: AppAdvisorToolRuntimeSurfaces;
  preserveActiveTab?: boolean;
  canCommit?: ChatPairingCheck;
  onUnsentStop?: (stopped: UnsentStop) => void;
  beforeCommit?: ChatSendBeforeCommitCheck;
  leftTerminal?: (
    settings: ExistingTabDispatchOptions,
  ) => Promise<TrustedWorktreeChatSendRequest | undefined>;
}

function getNullWindow(): BrowserWindow | null {
  return null;
}

let getWorktreeChatWindow: () => BrowserWindow | null = getNullWindow;
let specialNativeChatDispatcher:
  | ((
      request: ChatSendMessageRequest,
      authorization?: AuthorizedChatDispatch,
      canCommit?: ChatPairingCheck,
      onTurnAccepted?: () => void,
    ) => Promise<void>)
  | undefined;
let sendModelPreparer:
  | ((
      request: ChatSendMessageRequest,
      remote?: { canCommit?: ChatPairingCheck },
    ) => Promise<ChatSendMessageRequest>)
  | undefined;
let queuedAppAdvisorSurfaces: ChatServiceOptions['appAdvisorSurfaces'];

export function setSpecialNativeChatDispatcher(
  dispatch: (
    request: ChatSendMessageRequest,
    authorization?: AuthorizedChatDispatch,
    canCommit?: ChatPairingCheck,
    onTurnAccepted?: () => void,
  ) => Promise<void>,
  appAdvisorSurfaces: NonNullable<ChatServiceOptions['appAdvisorSurfaces']>,
): void {
  specialNativeChatDispatcher = dispatch;
  queuedAppAdvisorSurfaces = appAdvisorSurfaces;
}

export function getRegisteredAppAdvisorSurfaces(): ChatServiceOptions['appAdvisorSurfaces'] {
  return queuedAppAdvisorSurfaces;
}

export function setSendModelPreparer(
  prepare: (
    request: ChatSendMessageRequest,
    remote?: { canCommit?: ChatPairingCheck },
  ) => Promise<ChatSendMessageRequest>,
): void {
  sendModelPreparer = prepare;
}

export function setWorktreeChatWindowAccessor(
  getWindow: () => BrowserWindow | null,
): void {
  getWorktreeChatWindow = getWindow;
}

export async function emitHostQueueForcedCancellation(
  target: ChatQueueTarget,
  turnUserMessageId?: string,
): Promise<void> {
  const data = {
    type: 'result',
    is_error: false,
    result: 'Cancelled',
    ...(turnUserMessageId
      ? { canopy_turn_user_message_id: turnUserMessageId }
      : {}),
  } as const;
  const hosted = mainHostedTurnFor(target, turnUserMessageId);
  if (hosted && turnUserMessageId)
    await hosted.forward({
      data,
      mutationId: `${turnUserMessageId}:forced-cancellation`,
      turnUserMessageId,
    });
  else
    await getChatStateService().ingestProviderEvent({
      projectId: target.projectId,
      worktreeId: target.worktreeId,
      chatId: target.chatId,
      data,
      mutationId: turnUserMessageId
        ? `${turnUserMessageId}:forced-cancellation`
        : `forced-cancellation:${target.chatId}:${randomUUID()}`,
      ...(turnUserMessageId ? { turnUserMessageId } : {}),
    });
  sendToWindow(getWorktreeChatWindow(), IPC_CHANNELS.chatEvent, {
    projectId: target.projectId,
    worktreeId: target.worktreeId,
    chatId: target.chatId,
    data,
  });
}

function turnAuthTarget(
  turn: AutomationTurnFacts,
  target: TurnAuthPreflightTarget,
): TurnAuthPreflightTarget {
  const { accountResolution } = turnAccountResolution(turn);
  return accountResolution ? { ...target, accountResolution } : target;
}

function getRequestInitiationSource(
  request: unknown,
): ChatSendMessageRequest['initiationSource'] {
  if (!request || typeof request !== 'object') {
    return undefined;
  }
  const value = (request as Record<string, unknown>)['initiationSource'];
  if (isUsageInitiationSource(value)) return value;
  return Reflect.get(request, 'automationName') !== undefined ||
    Reflect.get(request, 'watcherFired') !== undefined
    ? 'automation'
    : undefined;
}

export async function assertWatcherDeliveryIngress(request: {
  projectId: string;
  worktreeId: string;
  chatId?: string;
  watcherFired?: unknown;
  watcherDeliveryId?: string;
}): Promise<void> {
  if (!request.watcherFired || !request.watcherDeliveryId) return;
  if (!request.chatId)
    throw new WatcherDeliveryHeldError('runtime_unavailable');
  const check = await checkWatcherDeliveryIngress({
    ...request,
    chatId: request.chatId,
  });
  if (!check.allowed) throw new WatcherDeliveryHeldError(check.reason);
}

function whileWatcherMayDeliver<T>(
  request: Parameters<typeof assertWatcherDeliveryIngress>[0],
  send: () => Promise<T>,
): Promise<T> {
  if (!request.watcherFired || !request.watcherDeliveryId) return send();
  const recheck = (): Promise<void> =>
    assertWatcherDeliveryIngress(request).catch((error: unknown) => {
      throw error instanceof WatcherDeliveryHeldError &&
        error.reason === 'runtime_unavailable'
        ? serviceBusySend(error)
        : error;
    });
  return whileSendIsWanted({ recheck }, send);
}

async function assertBotSendScope(
  request: Pick<ChatSendMessageRequest, 'projectId' | 'worktreeId' | 'chatId'>,
): Promise<void> {
  if (!isBotProjectId(request.projectId)) return;
  const { assertBotChatScope } = await import('../bots/bot-chat-scope');
  const check = (): Promise<void> => assertBotChatScope(request, 'send');
  await (isMainHostedForwardRoute({ send: {} })
    ? withMainHostedChatReads(request, check)
    : check());
}

export type DaemonHostChatSend = (
  request: ChatSendMessageRequest,
  feature: DaemonHostChatFeature,
  initiator: DaemonHostChatInitiator,
  requiredAccountProxyConnectionId?: string,
) => Promise<boolean>;

let daemonHostChatSend: DaemonHostChatSend | undefined;

export function setDaemonHostChatSend(
  send: DaemonHostChatSend | undefined,
): void {
  daemonHostChatSend = send;
}

export async function sendHostChatThroughDaemon(
  request: ChatSendMessageRequest,
  feature: DaemonHostChatFeature,
  initiator: DaemonHostChatInitiator,
  requiredAccountProxyConnectionId?: string,
): Promise<boolean> {
  if (resolveChatMessagingRoute()() !== 'daemon') return false;
  if (
    !daemonHostChatSend ||
    !(await (requiredAccountProxyConnectionId === undefined
      ? daemonHostChatSend(request, feature, initiator)
      : daemonHostChatSend(
          request,
          feature,
          initiator,
          requiredAccountProxyConnectionId,
        )))
  )
    throw daemonHostSendUnwired(
      'Chat sends run on the background service, which cannot take this one yet.',
    );
  return true;
}

async function hostedOpener<T>(
  operation: 'core.chat.message.send' | 'core.chat.turn.launch',
  invoke: () => Promise<T>,
): Promise<T> {
  try {
    return await invoke();
  } catch (error) {
    if (error instanceof MainHostedPromptNotSentError) throw error;
    if (error instanceof MainHostedForwardAbortedError) throw error;
    const typed = typedChatDaemonError(error);
    if (isChatTurnBusy(error) || error instanceof MessageRefusedBeforeSaveError)
      throw error;
    if (typed instanceof CanopyOperationError) throw typed;
    throw new CanopyOperationError(
      {
        kind: 'unavailable',
        message: 'The desktop daemon is not reachable now.',
        details: { reason: 'host_unavailable', operation },
        retry: { kind: 'same_request', delayMs: 1000 },
      },
      error,
    );
  }
}

function hostedPromptFacts(
  request: ChatSendMessageRequest,
  guarded: boolean,
): MainHostedTurnClaimFields {
  const banner = buildAutomationInfoMessage(request, request.userMessageId);
  const watcher = request.watcherFired;
  const combined = watcher?.combinedWatchers;
  const ids =
    request.consolidatedWatcherUserMessageIds?.filter(
      (id) => id !== request.userMessageId,
    ) ?? [];
  if (!guarded && !request.remoteInput && !banner && !combined && !ids.length)
    return {};
  const invalidKind = (kind: string): boolean => !kind || kind.length > 256;
  const sender = agentSenderOf(
    isAutomationSend(request) ? withoutAutomationSendFacts(request) : request,
  ).kind;
  if (
    request.text.length > 524288 ||
    ((!request.remoteInput || sender !== 'none') &&
      refusesStagedLocalFiles(request, guarded)) ||
    sender === 'invalid' ||
    request.autoResume ||
    request.resumesInterruptedTurn ||
    request.initiationSource === 'hook' ||
    request.managedDelegationDeliveryId ||
    request.sendWhileRunning ||
    request.steerTurnId ||
    isTerminalBackedInterfaceMode(request.interfaceMode) ||
    (banner && (request.automationName?.trim().length ?? 0) > 256) ||
    (watcher && invalidKind(watcher.kind)) ||
    (combined &&
      (combined.length < 2 ||
        combined.length > 64 ||
        combined.some(
          ({ kind, text }) => invalidKind(kind) || text.length > 200000,
        ))) ||
    ids.length !== (combined?.length ?? 1) - 1 ||
    ids.length !== new Set(ids).size ||
    ids.some((id) => !id || id.length > 512 || id.includes(':'))
  )
    throw canopyCapabilityUnavailableError(
      'This message has files, a sender or other details that the background service cannot take yet. Nothing was sent.',
    );
  return {
    stagedPrompt: { original_text: request.text },
    ...(banner ? { automationStartBanner: true } : {}),
    ...(ids.length ? { constituentUserMessageIds: ids } : {}),
  };
}

function openHostedPrompt(
  turn: {
    open(
      request: ChatSendMessageRequest,
      guarded: boolean,
    ): ReturnType<MainHostedTurn['open']>;
  },
  request: ChatSendMessageRequest,
  guarded: boolean,
): ReturnType<MainHostedTurn['open']> {
  const name = request.automationName?.trim();
  return turn.open(
    name === request.automationName
      ? request
      : { ...request, automationName: name },
    guarded,
  );
}

function mainHostedClaimFields(
  request: ChatSendMessageRequest,
  instructionsSnapshot: string | undefined,
  options: ChatServiceOptions,
): MainHostedTurnClaimFields {
  const executionContext =
    options.executionContext ?? request.automationDispatch?.executionContext;
  const instructionIds = request.pendingSystemInstructions?.map(({ id }) => id);
  return {
    ...(instructionsSnapshot === undefined ? {} : { instructionsSnapshot }),
    ...(request.title ? { title: request.title } : {}),
    ...(request.turnOverride?.model
      ? { modelOverride: request.turnOverride.model }
      : {}),
    ...(executionContext !== undefined
      ? { automationLineage: { executionContext } }
      : {}),
    ...(instructionIds?.length
      ? { consumedPendingSystemInstructionIds: instructionIds }
      : {}),
    ...(request.startsNewTrackedChat ? { claimsChatStart: true } : {}),
    ...(retrySendOf(request)
      ? {}
      : hostedPromptFacts(request, !!options.canCommit)),
  };
}

export async function ensureHostedChat(
  request: ChatSendMessageRequest,
  options: ChatServiceOptions & { localComposer?: LocalComposerPress },
  signal: AbortSignal,
  savesOnly = false,
): Promise<void> {
  const { projectId, worktreeId, chatId } = request;
  const { tabsFile } = await readSessionChatScope(projectId, worktreeId).catch(
    (error: unknown) => {
      if (isDisconnectedChatRead(error))
        options.localComposer?.disconnected(error);
      throw error;
    },
  );
  const tab = tabsFile.tabs.find(({ id }) => id === chatId);
  if (tab) {
    if (tab.kind === 'file' || tab.readOnly)
      throw canopyCapabilityUnavailableError();
    return;
  }
  if (
    request.remoteInput ||
    request.executionHarnessChoice ||
    (request.initiationSource === 'hook' &&
      tabsFile.tabs.some(({ id }) => id === tabsFile.activeTabId))
  )
    throw canopyCapabilityUnavailableError(
      'The background service cannot start this chat without switching to it yet. Nothing was sent.',
    );
  if (!savesOnly && !mainHostedTurnsAvailable())
    throw mainHostedUnserved('core.chat.message.send');
  const { dispatchCanonicalChatCommand } = await import('../ipc/chat');
  signal.throwIfAborted();
  const assertMayCommit = (): void => {
    assertChatPairingAuthorized(options.canCommit);
    options.beforeCommit?.();
  };
  const background = request.preserveActiveTab || options.preserveActiveTab;
  if (!background) assertMayCommit();
  const result = await dispatchCanonicalChatCommand(
    {
      schemaVersion: 1,
      projectId,
      worktreeId,
      commandId: `chat-create:${chatId}:${request.userMessageId}`,
      command: {
        type: 'chat.create_tab',
        tabId: chatId,
        title: request.title ?? firstLineTitle(request.text),
        providerType: request.providerType,
        model: request.model,
        modelConfig:
          request.turnOverride?.modelConfig?.thinkingLevel === 'persistent'
            ? undefined
            : request.modelConfig,
        approvalMode: request.approvalMode,
        planMode: request.planMode,
        proposalMode: request.codexProposalMode,
        pluginSelections: request.pluginSelections,
        interfaceMode: request.interfaceMode,
        selectedRepoId: request.selectedRepoId,
        deferredToolsAllowed: request.deferredToolsAllowed,
      },
    },
    background
      ? { preserveActiveTab: true, beforeCommit: assertMayCommit }
      : undefined,
  );
  if (
    (result.outcome !== 'applied' && result.outcome !== 'already_applied') ||
    result.entityId !== chatId
  )
    throw canopyCapabilityUnavailableError();
}

async function claimHostedTurn(
  turn: MainHostedTurn,
  request: ChatSendMessageRequest,
  instructionsSnapshot: string | undefined,
  options: ChatServiceOptions,
): Promise<Pick<MainHostedClaim, 'stricterMode'>> {
  assertChatPairingAuthorized(options.canCommit);
  options.beforeCommit?.();
  const { turnRunId, stricterMode } = await hostedOpener(
    'core.chat.turn.launch',
    () =>
      turn.claim(mainHostedClaimFields(request, instructionsSnapshot, options)),
  );
  if (!turnRunId?.trim()) throw canopyCapabilityUnavailableError();
  return { ...(stricterMode && { stricterMode }) };
}

export interface MainHostedDispatch {
  request: ChatSendMessageRequest;
  mainHosted: MainHostedTurn;
  admissionSignal: AbortSignal;
  openMainHosted: () => Promise<boolean>;
  claimMainHosted: (instructionsSnapshot?: string) => Promise<void>;
  onTurnAccepted: (sessionDisposed?: boolean) => void;
  result: () => ChatSendMessageResult;
  release: (error?: unknown) => Promise<void>;
}

function cancelMainHostedReload(
  target: MainHostedTurn['target'],
  stopped?: MainHostedTurn,
): void {
  const holder =
    stopped && runningMainHostedTurn(target, { includePending: true });
  if (holder && holder !== stopped) return;
  deferredToolsReloadCoordinator.cancelActiveReload(
    target,
    'Deferred-tools reload was cancelled because the user stopped the chat.',
  );
}

function endHostedTurnWork(
  target: Pick<MainHostedTurn['target'], 'projectId' | 'worktreeId' | 'chatId'>,
  exact = false,
): void {
  const { projectId, worktreeId, chatId } = target;
  if (!exact)
    void suppressCodexAuthenticationRecovery({ projectId, worktreeId, chatId });
  stopRunningSecretCommands({ projectId, worktreeId, chatId });
}

export async function stopMainHostedSend(
  target: ChatCancelRequest,
  expectedUserMessageId?: string,
  runningOnly = false,
  options?: {
    readonly localStopId?: string;
    readonly withdrawWaiting?: boolean;
    readonly leavesWaiting?: true;
  },
): Promise<boolean> {
  const named =
    options?.withdrawWaiting === true &&
    expectedUserMessageId !== undefined &&
    !runningOnly;
  const withdraws = named && options.leavesWaiting !== true;
  const turn =
    expectedUserMessageId === undefined
      ? (runningMainHostedTurn(target) ?? pendingMainHostedTurn(target))
      : (mainHostedTurnFor(target, expectedUserMessageId) ??
        runningHostedWakeAfter(target, expectedUserMessageId));
  const retryStopped =
    !runningOnly &&
    mainHostedRetries()?.end(target, 'stop', expectedUserMessageId) === true;
  const starting =
    !runningOnly &&
    noteMainPromptStop(
      target,
      expectedUserMessageId,
      options?.localStopId !== undefined,
    );
  const agentSend =
    expectedUserMessageId ??
    turn?.target.userMessageId ??
    pendingAgentSendIn(target);
  const agentSendStopped =
    !runningOnly &&
    agentSend !== undefined &&
    stopPendingAgentSend(target, agentSend);
  const pairedStop =
    named || (expectedUserMessageId === undefined && !runningOnly)
      ? stopPendingPairedSends(target, expectedUserMessageId)
      : undefined;
  const pairedStopped = pairedStop && answerStopInTime(pairedStop, () => false);
  void pairedStopped?.catch(() => undefined);
  const askedStopped = stopAskedWakes(target, expectedUserMessageId);
  void askedStopped?.catch(() => undefined);
  if (askedStopped)
    endHostedTurnWork(target, expectedUserMessageId !== undefined);
  if (!turn && (pairedStopped || askedStopped)) {
    await pairedStopped;
    await askedStopped;
    return true;
  }
  if (!turn && (starting || agentSendStopped)) return true;
  if (!turn && retryStopped) return true;
  if (!turn && named)
    return retryMainHostedStop(target, expectedUserMessageId, withdraws);
  if (!turn || (runningOnly && !turn.isClaimConfirmed)) {
    const [stopped] = await Promise.all([
      turn?.isStarting && stopMainHostedSend(target, turn.target.userMessageId),
      askedStopped,
    ]);
    return stopped === true || askedStopped !== undefined;
  }
  const saved = runningOnly ? undefined : answerStopInTime(turn.stopOffer());
  void saved?.catch(() => undefined);
  const stopped = turn.stopFromWindow(
    runningOnly,
    withdraws,
    () =>
      stopMainHostedHarness(turn.target, (session) =>
        turn.isClaimed ? stopMainHostedTurn(turn, session) : Promise.resolve(),
      ),
    options?.localStopId,
  );
  if (!saved) await stopped;
  else {
    void stopped.catch(() => undefined);
    endHostedTurnWork(turn.target, expectedUserMessageId !== undefined);
    cancelMainHostedReload(turn.target, turn);
    if (!(await saved)) await stopped;
  }
  await pairedStopped;
  await askedStopped;
  return true;
}

function claimsRetainedTerminalInput(request: ChatSendMessageRequest): boolean {
  return (
    isTerminalBackedInterfaceMode(request.interfaceMode) &&
    (request.nativeAutomationRunInputId === request.userMessageId ||
      request.agentSenderProvenance !== undefined)
  );
}

function reserveHostedTurn(
  request: ChatSendMessageRequest,
  target: Parameters<typeof openMainHostedTurn>[0],
): MainHostedTurn {
  if (isAutomationRunInput(request)) noteHostedAutomationTurn(request);
  const turn = openMainHostedTurn(target);
  noteSendStoppable(target);
  return turn;
}

async function besideStoppingAgent(
  request: ChatSendMessageRequest,
): Promise<Error> {
  const refusal = new CanopyOperationError({
    kind: 'capability_unavailable',
    message: AGENT_STILL_STOPPING,
    details: { reason: AGENT_STOPPING_REASON, effects: 'none' },
    retry: { kind: 'never' },
  });
  const told = refusalFor(request, refusal);
  if (told !== refusal) {
    const { earlierTryMayHaveArrived } =
      await import('../canopy-runtime/local-composer-press');
    return earlierTryMayHaveArrived(request)
      ? new MainHostedDeliveryUnknownError()
      : told;
  }
  if (isRefusedBeforeSave(told)) return told;
  const { ChatTurnBusyError } = await import('./chat-queue-access');
  return new ChatTurnBusyError();
}

async function steerWaits(request: ChatSendMessageRequest): Promise<boolean> {
  if (request.sendWhileRunning !== 'steer' || !request.pluginSelections)
    return false;
  const { steerChangesLivePlugins } = await import('../lib/turn-session-reuse');
  return steerChangesLivePlugins(request);
}

export function waitsForOffer(
  request: ChatSendMessageRequest,
  behindTurn = false,
): boolean {
  if (!pairedSendsWait() || !runsOffersOf(request.projectId, true))
    return false;
  if (!behindTurn) return daemonCarriesWhole(request);
  const named = asNamedBySender(request);
  return daemonCarriesWhole(
    named.modelSelectionMode === 'auto'
      ? { ...named, modelSelectionMode: undefined }
      : named,
  );
}

export async function prepareMainHostedDispatch(
  request: ChatSendMessageRequest,
  options: ChatServiceOptions & {
    localComposer?: LocalComposerPress;
    requireConnectedChoices?: boolean;
    beforeWaiting?: () => Promise<void>;
    behindTurn?: true;
  },
  remoteBridge?: VoiceBridgeIdentity,
): Promise<MainHostedDispatch | ChatSendMessageResult> {
  const stated = takeStatedBilling(request);
  request = stated.request;
  const { canCommit } = options;
  const assertWanted = (): void => {
    assertChatPairingAuthorized(canCommit);
    options.beforeCommit?.();
  };
  options.admissionSignal?.throwIfAborted();
  options.beforeCommit?.();
  const sharing = memoryHoldSharedBeforeSend(options.admissionSignal);
  if (sharing) await sharing;
  options.admissionSignal?.throwIfAborted();
  const { ChatTurnBusyError } = await import('./chat-queue-service');
  assertChatPairingAuthorized(canCommit);
  const fromDevice = !!remoteBridge || !!canCommit || !!request.remoteInput;
  const stoppedTry = async (
    answer: Promise<ChatSendMessageResult>,
  ): Promise<ChatSendMessageResult> => {
    const given = await answer;
    if (fromDevice && (given.stoppedSave || given.refusedSend))
      throw new ChatTurnBusyError();
    return given;
  };
  const stoppedBefore = heldSendAnswer(request);
  if (stoppedBefore) return await stoppedTry(stoppedBefore);
  const startsPlan = planSendAttemptOf(request.userMessageId) !== undefined;
  if (
    remoteBridge &&
    !startsPlan &&
    waitsForOffer(request, options.behindTurn)
  ) {
    await options.beforeWaiting?.();
    assertChatPairingAuthorized(canCommit);
    await sendPairedMessage(
      {
        projectId: request.projectId,
        worktreeId: request.worktreeId,
        chatId: request.chatId,
        userMessageId: request.userMessageId,
        remoteBridge,
      },
      request,
    );
    return { disposition: 'dispatched' };
  }
  if (options.behindTurn) throw new ChatTurnBusyError();
  options.admissionSignal?.throwIfAborted();
  options.beforeCommit?.();
  assertChatPairingAuthorized(canCommit);
  const instructions = takesStoredInstructions(
    request,
    !!remoteBridge || !!canCommit,
  );
  const running = runningMainHostedTurn(request);
  if (running) {
    if (running.target.userMessageId === request.userMessageId) {
      await running.claim();
      if (!(await running.started)) throw new ChatTurnBusyError();
      return { disposition: 'already_accepted' };
    }
    if (startsPlan) throw new ChatTurnBusyError();
    request = queuedOnAuto(
      request,
      running.isWake || (!fromDevice && (await steerWaits(request))),
    );
    mainHostedFollowUp(
      request,
      !!remoteBridge || !!canCommit,
      options.localComposer,
    );
    if (request.sendWhileRunning !== 'steer')
      await withStoredChoices(request, options.localComposer);
    await assertPluginsSaved(request, options.localComposer);
    const input = instructions
      ? await withStoredInstructions(request)
      : request;
    await assertHostedHandOffAllowed(request);
    options.beforeCommit?.();
    assertChatPairingAuthorized(canCommit);
    const delivered = await whileSendIsWanted({ assertWanted }, () =>
      running.deliverInput({
        ...(options.localComposer && { localComposer: options.localComposer }),
        kind: request.sendWhileRunning === 'steer' ? 'steer' : 'queue_pickup',
        ...(remoteBridge && { remoteBridge }),
        request: input,
      }),
    );
    if (delivered === true) return { disposition: 'dispatched' };
    if (!delivered || runningMainHostedTurn(request, { includePending: true }))
      throw new ChatTurnBusyError();
    options.admissionSignal?.throwIfAborted();
    assertChatPairingAuthorized(canCommit);
  }
  const pending = pendingMainHostedTurn(request);
  if (pending) {
    if (
      pending.target.userMessageId === request.userMessageId &&
      (await pending.started)
    )
      return { disposition: 'already_accepted' };
    const stopped = heldSendAnswer(request);
    if (stopped) return await stoppedTry(stopped);
    throw new ChatTurnBusyError();
  }
  const stoppedSince = heldSendAnswer(request);
  if (stoppedSince) return await stoppedTry(stoppedSince);
  if (isAgentStopping(request)) throw await besideStoppingAgent(request);
  const turn = reserveHostedTurn(request, {
    projectId: request.projectId,
    worktreeId: request.worktreeId,
    chatId: request.chatId,
    userMessageId: request.userMessageId,
    ...(remoteBridge ? { remoteBridge } : {}),
  });

  const stop = turn.preparation;
  const admissionSignal = options.admissionSignal
    ? AbortSignal.any([stop.signal, options.admissionSignal])
    : stop.signal;
  let needsWithdrawal = false;
  let accepted = false;
  let handedOff = false;
  let retainedClaimId: string | undefined;
  const { onUnsentStop } = options;
  if (onUnsentStop)
    turn.onUnsentStop(() => onUnsentStop({ request, fromDevice }));
  turn.bindAbort(() => abortMainHostedHarness(turn.target));
  try {
    request = await checkMainHostedSend(request, {
      billing: stated.billing,
      localComposer: options.localComposer,
      requireConnectedChoices: options.requireConnectedChoices,
      instructions,
      startsNewSession: options.startsNewSession,
      unstoredInstructionIds: options.unstoredInstructionIds,
      stop: admissionSignal,
    });
    await assertHostedHandOffAllowed(request);
    admissionSignal.throwIfAborted();
  } catch (error) {
    turn.releaseUnopened();
    throw error;
  }
  return {
    request,
    mainHosted: turn,
    admissionSignal,
    openMainHosted: async () => {
      admissionSignal.throwIfAborted();
      hostedPromptFacts(request, !!canCommit);
      if (claimsRetainedTerminalInput(request)) {
        const claimInput: (
          target: MainHostedTurn['target'],
          input: { action: 'claim' },
          mutationId: string,
        ) => Promise<boolean> = mainHostedTerminalInput;
        const id = randomUUID();
        if (await claimInput(turn.target, { action: 'claim' }, id))
          retainedClaimId = id;
      }
      assertChatPairingAuthorized(canCommit);
      options.beforeCommit?.();
      admissionSignal.throwIfAborted();
      await ensureHostedChat(request, options, admissionSignal);
      admissionSignal.throwIfAborted();
      assertChatPairingAuthorized(canCommit);
      options.beforeCommit?.();
      needsWithdrawal = true;
      const notWritten = options.localComposer?.writing();
      const receipt = await whileSendIsWanted({ assertWanted }, () =>
        hostedOpener('core.chat.message.send', () =>
          openHostedPrompt(turn, request, !!canCommit),
        ).catch((error: unknown) => {
          if (!turn.hasLeft) {
            notWritten?.();
            needsWithdrawal = false;
            admissionSignal.throwIfAborted();
          }
          if (
            error instanceof CanopyOperationError &&
            error.payload.kind !== 'unavailable' &&
            error.payload.kind !== 'deadline_exceeded' &&
            error.payload.kind !== 'internal'
          )
            needsWithdrawal = false;
          throw error;
        }),
      );
      if (receipt.alreadyAccepted) {
        needsWithdrawal = false;
        return false;
      }
      const setup = claimWorktreeGitSetup(
        request.projectId,
        request.worktreeId,
      );
      if (setup) {
        const stopped = new Promise<'cancelled'>((resolve) => {
          admissionSignal.addEventListener(
            'abort',
            () => resolve('cancelled'),
            { once: true },
          );
        });
        const outcome = admissionSignal.aborted
          ? 'cancelled'
          : await Promise.race([setup, stopped]);
        if (outcome !== 'ready')
          throw new CanopyOperationError({
            kind: outcome === 'cancelled' ? 'cancelled' : 'failed_precondition',
            message:
              outcome === 'cancelled'
                ? 'Message withdrawn.'
                : "Couldn't send the message because Git setup failed.",
            details: { reason: 'withdrawn', setup: outcome },
            retry: { kind: 'never' },
          });
      }
      admissionSignal.throwIfAborted();
      assertChatPairingAuthorized(canCommit);
      return true;
    },
    claimMainHosted: async (instructionsSnapshot) => {
      admissionSignal.throwIfAborted();
      const { stricterMode } = await claimHostedTurn(
        turn,
        request,
        instructionsSnapshot,
        options,
      );
      accepted = true;
      if (stricterMode)
        throw new MainHostedPromptNotSentError(
          "The chat's approval mode changed first.",
        );
      admissionSignal.throwIfAborted();
      assertChatPairingAuthorized(canCommit);
    },
    onTurnAccepted: (sessionDisposed) => {
      handedOff = true;
      turn.notePromptSent(sessionDisposed);
      options.onTurnAccepted?.(sessionDisposed);
    },
    result: () => ({
      disposition: handedOff ? 'dispatched' : 'already_accepted',
    }),
    release: async (failure) => {
      if (handedOff) return;
      if (retainedClaimId) {
        const restore = {
          action: 'restore' as const,
          claimMutationId: retainedClaimId,
        };
        await mainHostedTerminalInput({ ...turn.target }, restore).catch(
          () => undefined,
        );
      }
      if (!needsWithdrawal) return forgetMainHostedTurn(turn);
      await closeMainHostedTurn(
        turn,
        stop.signal.aborted && accepted
          ? 'cancelled'
          : accepted
            ? 'abandoned'
            : 'withdrawn',
      ).catch((error: unknown) => {
        logMainProcessWarn(
          '[chat-service] Failed to release a main-hosted send',
          error,
        );
        if (isMainHostedSendUnsettled(error)) throw error;
      });
      const shown = closedSendError(turn, failure);
      if (shown !== failure) throw shown;
    },
  };
}

export async function dispatchLocalWorktreeChatMessage(
  request: ChatSendMessageRequest,
  canCommit?: ChatPairingCheck,
  remoteSend = false,
  startNowOnly?: true,
  hostFeature?: DaemonHostChatFeature,
  hosted?: MainHostedDispatch,
  requiredAccountProxyConnectionId?: string,
  executionContext?: string,
): Promise<void> {
  const stated = takeStatedBilling(request);
  request = stated.request;
  assertChatPairingAuthorized(canCommit);
  if (
    'watcherFired' in request &&
    request.watcherFired &&
    'watcherDeliveryId' in request &&
    request.watcherDeliveryId
  )
    await assertWatcherDeliveryIngress(request);
  validateId(request.projectId, 'projectId');
  validateId(request.worktreeId, 'worktreeId');
  validateId(request.chatId, 'chatId');
  validateId(request.userMessageId, 'userMessageId');
  validateOptionalRepoId(request.selectedRepoId, 'selectedRepoId');
  assertChatScopeAcceptsTurns(request.projectId, request.worktreeId);
  await assertBotSendScope(request);
  parseChatActivePlanContext(request.activePlan);
  if (requiredAccountProxyConnectionId !== undefined && hosted)
    throw accountProxyUnwired();
  if (hosted) throw unrunMessageRefusal();
  const mainHosted = isMainHostedForwardRoute({
    send: isBotProjectId(request.projectId)
      ? {}
      : await storedRouteFacts(
          request,
          appSenderOf(request, hostFeature, {
            startNowOnly,
            pinned: requiredAccountProxyConnectionId !== undefined,
          }),
          request,
        ),
  });
  if (requiredAccountProxyConnectionId !== undefined && !mainHosted) {
    if (
      hostFeature !== 'usage-resume' ||
      remoteSend ||
      canCommit !== undefined ||
      executionContext !== undefined ||
      resolveChatMessagingRoute()() !== 'daemon'
    )
      throw accountProxyUnwired();
    return sendPinnedResumeThroughDaemon(
      request,
      requiredAccountProxyConnectionId,
      (sent) =>
        sendHostChatThroughDaemon(
          sent,
          hostFeature,
          'local',
          requiredAccountProxyConnectionId,
        ),
    );
  }
  if (executionContext !== undefined && !mainHosted)
    throw daemonHostSendUnwired(
      'This chat cannot run on the background service yet.',
    );
  if (!mainHosted) {
    if (startNowOnly) {
      if (hostFeature || remoteSend || canCommit !== undefined)
        throw daemonHostSendUnwired('This chat cannot start a turn right now.');
      return sendRetryThroughDaemon(request, (sent) =>
        sendHostChatThroughDaemon(sent, 'usage-resume', 'local'),
      );
    }
    if (!hostFeature || daemonHostChatFeatureOf(request) !== hostFeature)
      throw daemonHostSendUnwired(
        'This message cannot run on the background service yet.',
      );
    const sent = await whileWatcherMayDeliver(request, () =>
      sendHostChatThroughDaemon(
        request,
        hostFeature,
        canCommit !== undefined || remoteSend ? 'remote' : 'local',
      ),
    );
    if (!sent)
      throw daemonHostSendUnwired(
        'This chat cannot run on the background service yet.',
      );
    return;
  }
  if (retrySendOf(request)) throw unrunMessageRefusal();
  const refusal = await accountRefusalOfInAppToolSignInResume(request);
  if (refusal !== undefined) throw daemonHostSendUnwired(refusal);
  return withMainHostedChatReads(request, () =>
    whileWatcherMayDeliver(request, () =>
      dispatchMainHostedWorktreeChatMessage(
        request,
        canCommit,
        remoteSend,
        startNowOnly,
        hostFeature,
        requiredAccountProxyConnectionId,
        executionContext,
        stated.billing,
      ),
    ),
  );
}

async function stopMainHostedHarness(
  { projectId, worktreeId, chatId }: ChatQueueTarget,
  stop?: (session: AgentSession) => Promise<void>,
  onClosing?: (closed: Promise<void>) => void,
): Promise<void> {
  const [{ destroySession, getSession }, { cancelTurnOnWorker }] =
    await Promise.all([
      import('@canopy/core-runtime/node/agent/session'),
      import('../agent-runs/turn-stop-fence'),
    ]);
  deferredToolsReloadCoordinator.cancelActiveReload({
    projectId,
    worktreeId,
    chatId,
  });
  const session = getSession(projectId, worktreeId, chatId);
  if (!session) return;
  try {
    await withinStopDeadline((stop ?? cancelTurnOnWorker)(session));
  } catch (error) {
    logMainProcessWarn(
      '[chat-service] A main-hosted turn did not stop; ending its session',
      error,
    );
    if (getSession(projectId, worktreeId, chatId) !== session) return;
    const closed = destroySession(projectId, worktreeId, chatId, {
      retainDelegations: true,
    });
    onClosing?.(closed);
    await withinStopDeadline(closed);
  }
}

function abortMainHostedHarness(target: ChatQueueTarget): Promise<void> {
  let closing: Promise<void> | undefined;
  const stopped = stopMainHostedHarness(target, undefined, (closed) => {
    closing = closed;
  });
  noteStoppingAgent(target, stopped, () => closing);
  return stopped;
}

async function hostSendIsRunning(
  request: ChatSendMessageRequest,
): Promise<boolean> {
  if (isMainHostedPromptSent(request)) return true;
  const running = runningMainHostedTurn(request, { includePending: true });
  if (
    running?.promptSent &&
    running.target.userMessageId === request.userMessageId
  )
    return true;
  const { daemon } = await readSessionChatScope(
    request.projectId,
    request.worktreeId,
  );
  if (running || (daemon && daemonChatTurnActive(daemon, request.chatId))) {
    const { ChatTurnBusyError } = await import('./chat-queue-service');
    throw new ChatTurnBusyError();
  }
  return false;
}

async function dispatchMainHostedWorktreeChatMessage(
  request: ChatSendMessageRequest,
  canCommit: ChatPairingCheck | undefined,
  remoteSend: boolean,
  startNowOnly: true | undefined,
  hostFeature: DaemonHostChatFeature | undefined,
  requiredAccountProxyConnectionId?: string,
  executionContext?: string,
  billing?: CoreChatTurnComposerBilling,
): Promise<void> {
  if (
    requiredAccountProxyConnectionId !== undefined &&
    (hostFeature !== 'usage-resume' || !startNowOnly)
  )
    throw accountProxyUnwired();
  if (hostFeature) {
    if (remoteSend || canCommit) throw daemonRemoteHostSendUnwired();
    mainHostedHostSend(request, hostFeature);
    if (
      hostFeature === 'watcher-delivery' &&
      !isCoworkWorkspace(request.projectId)
    )
      throw daemonHostSendUnwired(
        "A watcher's message waits in the background service's queue.",
      );
  }
  const coworkTaskTurn =
    (hostFeature === 'usage-resume' ||
      hostFeature === 'watcher-delivery' ||
      retrySendOf(request) !== undefined) &&
    isCoworkWorkspace(request.projectId) &&
    !request.remoteInput;
  if (
    !coworkTaskTurn &&
    (isBotProjectId(request.projectId) ||
      isCoworkWorkspace(request.projectId) ||
      request.projectId === PIPELINE_EDITOR_PROJECT_ID)
  ) {
    const { isHostedBotDecisionDelivery } =
      await import('../app-advisor/hosted-bot-turn');
    const remote =
      remoteSend ||
      canCommit ||
      (request.remoteInput && !isHostedBotDecisionDelivery(request));
    if (
      request.projectId === PIPELINE_EDITOR_PROJECT_ID ||
      remote ||
      hostFeature ||
      !specialNativeChatDispatcher
    )
      throw daemonHostSendUnwired(
        'This chat cannot run on the background service yet.',
      );
    if (
      startNowOnly &&
      runningMainHostedTurn(request, { includePending: true })
    ) {
      const { ChatTurnBusyError } = await import('./chat-queue-service');
      throw new ChatTurnBusyError();
    }
    await specialNativeChatDispatcher(request);
    return;
  }
  if (hostFeature && (await hostSendIsRunning(request))) return;
  const paired = remoteSend || canCommit !== undefined || request.remoteInput;
  const waits = paired && pairedSendsWait() && daemonCarriesWhole(request);
  const open = runningMainHostedTurn(request);
  if (
    open &&
    !hostFeature &&
    !startNowOnly &&
    open.target.userMessageId !== request.userMessageId
  )
    mainHostedFollowUp(request, remoteSend || !!canCommit);
  let prepared = sendModelPreparer
    ? await sendModelPreparer(
        request,
        remoteSend ? (canCommit ? { canCommit } : {}) : undefined,
      )
    : request;
  const remoteBridge = paired ? await initiatingBridge(canCommit) : undefined;
  const target = {
    ...(remoteBridge && { remoteBridge }),
    projectId: prepared.projectId,
    worktreeId: prepared.worktreeId,
    chatId: prepared.chatId,
    userMessageId: prepared.userMessageId,
  };
  if (isStoppedSendHeld(target)) throw new MainHostedSendStoppedError(false);
  if (remoteBridge && waits) {
    if (startNowOnly) {
      const { ChatTurnBusyError } = await import('./chat-queue-service');
      throw new ChatTurnBusyError();
    }
    assertChatPairingAuthorized(canCommit);
    await sendPairedMessage(target, prepared);
    return;
  }
  const running = runningMainHostedTurn(target, { includePending: true });
  if (running) {
    const { ChatTurnBusyError } = await import('./chat-queue-service');
    if (
      startNowOnly ||
      hostFeature ||
      !running.isClaimed ||
      running.target.userMessageId === target.userMessageId
    )
      throw new ChatTurnBusyError();
    prepared = queuedOnAuto(
      prepared,
      running.isWake || (!paired && (await steerWaits(prepared))),
    );
    if (prepared.sendWhileRunning !== 'steer')
      await withStoredChoices(prepared);
    await assertPluginsSaved(prepared);
    assertChatPairingAuthorized(canCommit);
    mainHostedFollowUp(prepared, !!remoteBridge);
    const delivered = await whileSendIsWanted(
      { assertWanted: () => assertChatPairingAuthorized(canCommit) },
      () =>
        running.deliverInput({
          kind:
            prepared.sendWhileRunning === 'steer' ? 'steer' : 'queue_pickup',
          ...(remoteBridge && { remoteBridge }),
          request: prepared,
        }),
    );
    if (delivered === true) return;
    if (!delivered || runningMainHostedTurn(target, { includePending: true }))
      throw new ChatTurnBusyError();
    assertChatPairingAuthorized(canCommit);
  }
  const setup = waitForWorktreeGitSetup(
    prepared.projectId,
    prepared.worktreeId,
  );
  if (setup && startNowOnly) {
    const { ChatTurnBusyError } = await import('./chat-queue-service');
    throw new ChatTurnBusyError();
  }
  if (isAgentStopping(target)) throw await besideStoppingAgent(prepared);
  if (isMainPromptStopped(target) || isStoppedSendHeld(target))
    throw new MainHostedSendStoppedError(false);
  const turn = reserveHostedTurn(prepared, target);
  let send: ChatSendMessageRequest;
  try {
    send = await checkMainHostedSend(prepared, {
      billing,
      usageResume: hostFeature === 'usage-resume',
      instructions: takesStoredInstructions(
        prepared,
        !!remoteSend || !!canCommit,
      ),
      stop: turn.preparation.signal,
    });
    await assertMainHostedTurnMayStart(send, {
      hostFeature,
      ...(executionContext !== undefined && {
        owner: (): Promise<WorkOwner | undefined> =>
          resolveSessionWorkOwner(send),
      }),
    });
  } catch (error) {
    turn.releaseUnopened();
    throw error;
  }
  const claimMutationId = claimsRetainedTerminalInput(send)
    ? randomUUID()
    : undefined;
  turn.bindAbort(() => abortMainHostedHarness(target));
  const restore = async (): Promise<void> => {
    if (claimMutationId)
      await mainHostedTerminalInput(target, {
        action: 'restore',
        claimMutationId,
      }).catch(() => undefined);
  };
  try {
    turn.preparation.signal.throwIfAborted();
    assertChatPairingAuthorized(canCommit);
    if (claimMutationId)
      await mainHostedTerminalInput(target, {
        action: 'claim',
        mutationId: claimMutationId,
      });
  } catch (error) {
    if (isRetryableForwardError(error)) await restore();
    turn.releaseUnopened();
    throw error;
  }
  try {
    turn.preparation.signal.throwIfAborted();
    assertChatPairingAuthorized(canCommit);
    if (requiredAccountProxyConnectionId !== undefined) {
      const refusal = await pinnedResumeRefusal(
        send,
        requiredAccountProxyConnectionId,
      );
      if (refusal !== undefined) throw new Error(refusal);
    }
    if (hostFeature === 'usage-resume' && !send.autoResume)
      throw unrunMessageRefusal();
    const { alreadyAccepted } = await whileSendIsWanted(
      { assertWanted: () => assertChatPairingAuthorized(canCommit) },
      () => turn.open(send, !!canCommit, hostFeature),
    );
    if (alreadyAccepted) {
      forgetMainHostedTurn(turn);
      return;
    }
    const setupOutcome = setup ? await turn.waitForSetup(setup) : 'ready';
    if (setupOutcome === 'failed' && hostFeature)
      throw new CanopyOperationError({
        kind: 'failed_precondition',
        message: "Couldn't send the message because Git setup failed.",
        details: { reason: 'withdrawn', setup: setupOutcome },
        retry: { kind: 'never' },
      });
    if (setupOutcome !== 'ready') {
      await restore();
      await closeMainHostedTurn(turn, 'withdrawn');
      const lost = turn.promptQueued && unsentMainHostedPrompt(target);
      if (lost) throw lost;
      return;
    }
    turn.preparation.signal.throwIfAborted();
    throw unrunMessageRefusal();
  } catch (error) {
    if (!turn.isClaimed) await restore();
    if (turn.hasLeft || !turn.preparation.signal.aborted)
      await closeMainHostedTurn(
        turn,
        turn.isClaimed ? 'abandoned' : 'withdrawn',
      ).catch((unsettled: unknown) => {
        if (isMainHostedSendUnsettled(unsettled)) throw unsettled;
      });
    if (isMainHostedSendQueued(error)) return;
    throw closedSendError(turn, error);
  }
}

export async function queueWatcherChatMessage(
  request: ChatSendMessageRequest,
): Promise<void> {
  const feature = 'watcher-delivery';
  await assertWatcherDeliveryIngress(request);
  const { projectId, worktreeId, chatId, userMessageId } = request;
  validateId(projectId, 'projectId');
  validateId(worktreeId, 'worktreeId');
  validateId(chatId, 'chatId');
  validateId(userMessageId, 'userMessageId');
  assertChatScopeAcceptsTurns(projectId, worktreeId);
  if (isBotProjectId(projectId) || projectId === PIPELINE_EDITOR_PROJECT_ID)
    throw daemonHostSendUnwired(
      'This chat cannot run on the background service yet.',
    );
  const target = { projectId, worktreeId, chatId, userMessageId };
  await withMainHostedChatReads(request, async () => {
    mainHostedHostSend(request, feature);
    const prepared = sendModelPreparer
      ? await sendModelPreparer(request, undefined)
      : request;
    const setup = await waitForWorktreeGitSetup(projectId, worktreeId);
    if (setup !== undefined && setup !== 'ready')
      throw new CanopyOperationError({
        kind: 'failed_precondition',
        message: "Couldn't send the message because Git setup failed.",
        details: { reason: 'withdrawn', setup },
        retry: { kind: 'never' },
      });
    if (isMainPromptStopped(target) || isStoppedSendHeld(target))
      throw new MainHostedSendStoppedError(false);
    const send = await checkMainHostedSend(prepared);
    await assertMainHostedTurnMayStart(send);
    const queued = await watcherSendOf(send);
    if (queued.needsMain)
      throw daemonHostSendUnwired(
        'This chat cannot run on the background service yet.',
      );
    await whileSendIsWanted(
      {
        assertWanted: () => {
          if (isMainPromptStopped(target) || isStoppedSendHeld(target))
            throw new MainHostedSendStoppedError(false);
        },
      },
      () =>
        whileWatcherMayDeliver(request, () =>
          queueHostMessage(target, queued.send, {
            feature,
            needsMain: false,
          }),
        ),
    );
  });
}

servePinnedUsageResume((request, connectionId) =>
  dispatchLocalWorktreeChatMessage(
    request,
    undefined,
    false,
    true,
    'usage-resume',
    undefined,
    connectionId,
  ),
);

interface TurnChatFacts {
  readonly owner?: () => Promise<WorkOwner | undefined>;
  readonly newChat?: boolean;
  readonly hostFeature?: DaemonHostChatFeature;
}

export async function assertMainHostedTurnMayStart(
  request: ChatSendMessageRequest,
  chat: TurnChatFacts = {},
): Promise<void> {
  if (isMainHostedPromptSent(request)) return;
  await assertTurnMayStart(request, chat);
  await assertWorktreeTurnHarnessAllowed(
    request,
    () => storedTurnHarness(request),
    chat.hostFeature,
  );
}

async function assertTurnMayStart(
  request: ChatSendMessageRequest,
  { owner, newChat }: TurnChatFacts = {},
): Promise<void> {
  const { projectId, worktreeId, chatId, pluginSelections, providerType } =
    request;
  await assertTurnAuthDependencies({
    target: turnAuthTarget(request, { projectId, worktreeId, chatId }),
    send: request,
    ...(pluginSelections ? { pluginSelections } : {}),
    ...(providerType ? { providerType } : {}),
    ...(newChat ? { newChat } : {}),
  });
  await assertTurnModelGatewayRoute(
    request.model,
    providerType ??
      (request.model ? getProviderForModel(request.model) : undefined),
    owner ??
      ((): Promise<WorkOwner | undefined> =>
        resolveAiCreditsScopeOwner({
          kind: 'work',
          projectId,
          worktreeId,
          chatId,
        })),
    'before-save',
    { deferToPolicy: true },
  );
  await assertBackgroundServiceReachable();
}

async function assertWorktreeTurnHarnessAllowed(
  request: ChatSendMessageRequest,
  harness: () => Promise<string>,
  hostFeature?: DaemonHostChatFeature,
): Promise<void> {
  if (isBotProjectId(request.projectId) || !isBotModesEnabled()) return;
  const { botModeHarnessRefusal } =
    await import('../app-advisor/bot-mode-gate');
  const configuredHook = hostFeature === HOOK_CHAT_FEATURE;
  const refusal = await botModeHarnessRefusal(request, harness, {
    chatTurn: true,
    configuredHook,
  });
  if (refusal === null) return;
  if (configuredHook)
    throw new CanopyOperationError({
      kind: 'permission_denied',
      message: refusal,
      details: { reason: 'hook_bot_policy' },
      retry: { kind: 'never' },
    });
  throw new Error(refusal);
}

async function storedTurnHarness(
  request: ChatSendMessageRequest & OfferedMove,
): Promise<string> {
  if (request.executionHarness) return request.executionHarness;
  const found = (
    await readSessionChatScope(request.projectId, request.worktreeId)
  ).tabsFile.tabs
    .map(refuseUnreadTabFields)
    .find((candidate) => candidate.id === request.chatId);
  const tab = found && withoutStaleHarness(found, request);
  const model = request.model ?? tab?.model;
  return (
    tab?.executionHarness ??
    (model ? getExecutionHarnessForModel(model) : undefined) ??
    request.providerType ??
    tab?.providerType ??
    'claude'
  );
}

async function assertHostedHandOffAllowed(
  request: ChatSendMessageRequest,
): Promise<void> {
  if (!isBotHandOff(request)) return;
  await assertWorktreeTurnHarnessAllowed(request, () =>
    storedTurnHarness(request),
  );
}

export class ExistingTabDispatchTargetNotFoundError extends Error {
  constructor() {
    super('Target chat for Worktree Session prompt could not be found.');
    this.name = 'ExistingTabDispatchTargetNotFoundError';
  }
}

async function resolveClaudeForkResumeAnchor(
  projectId: string,
  worktreeId: string,
  chatId: string,
  atMessageId: string | undefined,
): Promise<string | undefined> {
  return resolveClaudeForkResumePoint(
    await readChatTranscript(projectId, worktreeId, chatId),
    atMessageId,
  );
}

const TERMINAL_CHAT_SETTING_FIELDS = [
  'model',
  'modelConfig',
  'providerType',
  'executionHarness',
  'planMode',
  'approvalMode',
  'pluginSelections',
  'interfaceMode',
] as const;

export const TERMINAL_CHAT_SETTINGS_DIFFER_MESSAGE =
  'Scheduled terminal chat settings differ from the live chat. Apply the settings in the chat before scheduling this prompt.';

function terminalChatSettingsDiffer(
  tab: Pick<PersistedChatTab, (typeof TERMINAL_CHAT_SETTING_FIELDS)[number]>,
  request: object,
): boolean {
  return TERMINAL_CHAT_SETTING_FIELDS.some((field) => {
    const requested: unknown = Reflect.get(request, field);
    if (requested === undefined) return false;
    if (field === 'planMode') return requested !== (tab.planMode ?? false);
    if (field === 'approvalMode') return requested !== tab.approvalMode;
    return JSON.stringify(requested) !== JSON.stringify(tab[field]);
  });
}

export async function assertTerminalChatAcceptsSettings(
  target: { projectId: string; worktreeId: string; chatId: string },
  settings: Partial<
    Pick<ChatSendMessageRequest, (typeof TERMINAL_CHAT_SETTING_FIELDS)[number]>
  >,
  read?: ServedChatReadOptions,
): Promise<void> {
  const { routeTaskChatSettingsRead } =
    await import('../project-discovery/runtime-state');
  const route = await routeTaskChatSettingsRead(
    target.projectId,
    target.worktreeId,
    target.chatId,
  );
  if (route.kind !== 'main') {
    if (route.kind !== 'settings_unserved')
      throw new TaskChatSettingsUnservedError();
    const served = await readServedChatDispatch(target, read);
    if (served.kind !== 'read') throw new TaskChatSettingsUnservedError();
    await withServedSettings(() =>
      assertTerminalTabAcceptsSettings(served.tab, settings),
    );
    return;
  }
  const tab = (
    await readChatTabsFile(target.projectId, target.worktreeId)
  ).tabs.find((candidate) => candidate.id === target.chatId);
  if (tab) assertTerminalTabAcceptsSettings(tab, settings);
}

function assertTerminalTabAcceptsSettings(
  tab: PersistedChatTab,
  settings: object,
): void {
  if (
    isTerminalBackedClaudeTab(tab) &&
    terminalChatSettingsDiffer(tab, settings)
  )
    throw new Error(TERMINAL_CHAT_SETTINGS_DIFFER_MESSAGE);
}

export const TARGET_CHAT_READONLY_MESSAGE = 'Target chat is readonly.';

export async function buildExistingTabDispatchOptions(
  projectId: string,
  worktreeId: string,
  chatId: string,
  read?: ServedChatReadOptions,
): Promise<ExistingTabDispatchOptions> {
  return (await readExistingTabDispatch(projectId, worktreeId, chatId, read))
    .options;
}

export async function readExistingTabDispatch(
  projectId: string,
  worktreeId: string,
  chatId: string,
  read?: ServedChatReadOptions,
): Promise<{ tab: PersistedChatTab; options: ExistingTabDispatchOptions }> {
  const { routeTaskChatSettingsRead, taskChatSettingsReadByMain } =
    await import('../project-discovery/runtime-state');
  const route = await routeTaskChatSettingsRead(projectId, worktreeId, chatId);
  switch (route.kind) {
    case 'main':
      break;
    case 'missing':
      throw new ExistingTabDispatchTargetNotFoundError();
    case 'read_only':
      throw new Error(TARGET_CHAT_READONLY_MESSAGE);
    case 'settings_unserved':
      return readServedTabDispatch(projectId, worktreeId, chatId, read);
  }
  const tabsFile = await readChatTabsFile(projectId, worktreeId);
  if (!taskChatSettingsReadByMain(projectId, worktreeId))
    throw new TaskChatSettingsUnservedError();
  const tab = tabsFile.tabs.find(
    (candidate) =>
      candidate.id === chatId && (candidate.kind ?? 'chat') === 'chat',
  );
  if (!tab) {
    throw new ExistingTabDispatchTargetNotFoundError();
  }
  if (tab.readOnly) {
    throw new Error(TARGET_CHAT_READONLY_MESSAGE);
  }
  return {
    tab,
    options: await dispatchOptionsFromTab(projectId, worktreeId, chatId, tab),
  };
}

async function readServedTabDispatch(
  projectId: string,
  worktreeId: string,
  chatId: string,
  read: ServedChatReadOptions | undefined,
): Promise<{ tab: PersistedChatTab; options: ExistingTabDispatchOptions }> {
  const served = await readServedChatDispatch(
    { projectId, worktreeId, chatId },
    read,
  );
  if (served.kind === 'missing')
    throw new ExistingTabDispatchTargetNotFoundError();
  if (served.kind === 'read_only')
    throw new Error(TARGET_CHAT_READONLY_MESSAGE);
  const { tab, claudeForkResumeAt } = served;
  return {
    tab,
    options: await withServedSettings(() =>
      dispatchOptionsFromTab(projectId, worktreeId, chatId, tab, () =>
        Promise.resolve(claudeForkResumeAt),
      ),
    ),
  };
}

export type ExistingTabDispatchOptions = Awaited<
  ReturnType<typeof dispatchOptionsFromTab>
>;

async function dispatchOptionsFromTab(
  projectId: string,
  worktreeId: string,
  chatId: string,
  tab: PersistedChatTab,
  readForkResumePoint = (): Promise<string | undefined> =>
    resolveClaudeForkResumeAnchor(
      projectId,
      worktreeId,
      chatId,
      tab.forkedFrom?.atMessageId,
    ),
): Promise<{
  providerType?: AgentProviderType;
  executionHarness?: PersistedChatTab['executionHarness'];
  model?: ChatModel;
  modelConfig?: AgentModelConfig;
  thinkingLevel?: PersistedChatTab['thinkingLevel'];
  codexFastModeEnabled?: PersistedChatTab['codexFastModeEnabled'];
  pluginSelections?: ChatTabPluginSelections;
  sessionApprovalRules?: PersistedChatTab['sessionApprovalRules'];
  deferredToolsAllowed?: boolean;
  planMode?: boolean;
  interfaceMode?: ChatInterfaceMode;
  sdkSessionId?: string;
  globalInstructionsSnapshot?: string;
  codexReconstructionSeedId?: string;
  claudeForkSession?: boolean;
  claudeForkResumeAt?: string;
  claudeForkStartsFresh?: boolean;
  selectedRepoId?: string;
  codexProposalMode?: 'optional' | 'required';
  aiCreditsRouting?: NonNullable<PersistedChatTab['aiCreditsRouting']>;
  subscriptionBillingOverride?: boolean;
}> {
  const effectiveInterfaceMode = getEffectiveClaudeChatInterfaceMode(
    tab.interfaceMode,
  );
  const persistedInterfaceMode =
    tab.interfaceMode === 'canopy'
      ? 'canopy'
      : getPersistedClaudeChatInterfaceMode(tab.interfaceMode);
  const dropTerminalSessionId =
    isTerminalBackedInterfaceMode(tab.interfaceMode) &&
    effectiveInterfaceMode === 'canopy';
  const sdkSessionId =
    tab.sdkSessionId && !dropTerminalSessionId ? tab.sdkSessionId : undefined;
  const aiCreditsRouting = effectiveTabAiCreditsRouting(
    tab.aiCreditsRouting,
    billedProviderFor(tab.providerType, tab.executionHarness),
  );

  const resumePointRequired =
    tab.forkedFrom?.resumePointRequired === true &&
    sdkSessionId !== undefined &&
    tab.claudeForkSessionOnNextSend === true;
  const claudeForkResumeAt =
    sdkSessionId && tab.claudeForkSessionOnNextSend && resumePointRequired
      ? await readForkResumePoint()
      : undefined;
  const safeSdkSessionId =
    sdkSessionId &&
    tab.claudeForkSessionOnNextSend &&
    resumePointRequired &&
    !claudeForkResumeAt
      ? undefined
      : sdkSessionId;
  const claudeForkStartsFresh =
    Boolean(sdkSessionId) &&
    tab.claudeForkSessionOnNextSend === true &&
    resumePointRequired &&
    !claudeForkResumeAt;

  return {
    ...(tab.providerType ? { providerType: tab.providerType } : {}),
    ...(tab.executionHarness ? { executionHarness: tab.executionHarness } : {}),
    ...(tab.model ? { model: tab.model } : {}),
    ...(tab.modelConfig ? { modelConfig: tab.modelConfig } : {}),
    ...(tab.thinkingLevel ? { thinkingLevel: tab.thinkingLevel } : {}),
    ...(typeof tab.codexFastModeEnabled === 'boolean'
      ? { codexFastModeEnabled: tab.codexFastModeEnabled }
      : {}),
    ...(tab.pluginSelections ? { pluginSelections: tab.pluginSelections } : {}),
    ...(tab.sessionApprovalRules
      ? { sessionApprovalRules: tab.sessionApprovalRules }
      : {}),
    ...answeredToolsPermission(tab),
    ...(tab.planMode == null ? {} : { planMode: tab.planMode }),
    ...(persistedInterfaceMode
      ? { interfaceMode: persistedInterfaceMode }
      : {}),
    ...(safeSdkSessionId ? { sdkSessionId: safeSdkSessionId } : {}),
    ...(safeSdkSessionId && tab.globalInstructionsSnapshot !== undefined
      ? { globalInstructionsSnapshot: tab.globalInstructionsSnapshot }
      : {}),
    ...(tab.codexReconstructionSeedId
      ? { codexReconstructionSeedId: tab.codexReconstructionSeedId }
      : {}),
    ...(safeSdkSessionId && tab.claudeForkSessionOnNextSend
      ? {
          claudeForkSession: true,
          ...(claudeForkResumeAt ? { claudeForkResumeAt } : {}),
        }
      : {}),
    ...(claudeForkStartsFresh ? { claudeForkStartsFresh: true } : {}),
    ...(tab.selectedRepoId ? { selectedRepoId: tab.selectedRepoId } : {}),
    ...(tab.proposalMode ? { codexProposalMode: tab.proposalMode } : {}),
    ...(aiCreditsRouting ? { aiCreditsRouting } : {}),
    ...(tab.subscriptionBillingOverride === true
      ? { subscriptionBillingOverride: true }
      : {}),
    ...(tab.modelSelectionMode === 'auto'
      ? { modelSelectionMode: 'auto' as const }
      : {}),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function firstLineTitle(text: string): string {
  const first = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);
  return first ? first.slice(0, 60) : `${REMOTE_CONTROL_LABEL} chat`;
}

export interface NewChatSendMessageRequest extends Omit<
  ChatSendMessageRequest,
  'chatId'
> {
  chatId?: undefined;
}

type WorktreeChatSendRequest =
  | ChatSendMessageRequest
  | HostRemoteControlChatSendPayload
  | NewChatSendMessageRequest;

type TrustedWorktreeChatSendRequest = WorktreeChatSendRequest & {
  agentSent?: AgentSentInfo;
  autoResume?: AutoResumeMetadata;
  nativeAutomationRunInputId?: string;
  nativeAutomationScheduleId?: string;
};

function normalizeRemoteControlChatModelConfig(
  request: WorktreeChatSendRequest,
): AgentModelConfig | undefined {
  const normalized =
    normalizeAgentModelConfig(request.modelConfig, 'chat') ?? {};
  if (
    normalized.fastMode === undefined &&
    typeof request.codexFastModeEnabled === 'boolean'
  ) {
    normalized.fastMode = request.codexFastModeEnabled;
  }
  if (
    normalized.thinkingLevel === undefined &&
    request.thinkingLevel !== undefined
  ) {
    normalized.thinkingLevel = request.thinkingLevel;
  }
  return Object.keys(normalized).length > 0 ? normalized : undefined;
}

function isChatAttachmentPromptContext(
  value: unknown,
): value is NonNullable<
  ChatSendMessageRequest['attachmentPromptContexts']
>[number] {
  if (!isRecord(value)) return false;
  return (
    typeof value.attachmentPath === 'string' &&
    isChatAttachmentPromptKind(value.promptKind)
  );
}

function getAttachmentPromptContexts(
  request: WorktreeChatSendRequest,
): ChatSendMessageRequest['attachmentPromptContexts'] {
  const value = (request as unknown as Record<string, unknown>)
    .attachmentPromptContexts;
  if (!Array.isArray(value)) return undefined;
  const contexts = value.filter(isChatAttachmentPromptContext);
  return contexts.length > 0 ? contexts : undefined;
}

function deriveChatTurnGroups(
  tab: PersistedChatTab,
): RemoteControlChatTurnGroup[] | undefined {
  if (
    tab.transcript &&
    !Object.prototype.propertyIsEnumerable.call(tab, 'messages')
  )
    return undefined;
  if (tab.messages.length === 0) return undefined;
  const windowedTab: PersistedChatTab =
    tab.messages.length <= REMOTE_CONTROL_CHAT_TRANSCRIPT_MESSAGE_LIMIT
      ? tab
      : {
          ...tab,
          messages: tab.messages.slice(
            -REMOTE_CONTROL_CHAT_TRANSCRIPT_MESSAGE_LIMIT,
          ),
        };
  return deriveChatTurnGroupsFromWindow(windowedTab);
}

function deriveChatTurnGroupsFromWindow(
  tab: PersistedChatTab,
): RemoteControlChatTurnGroup[] | undefined {
  const groups: RemoteControlChatTurnGroup[] = [];
  let pendingUserMessageId: string | null = null;
  let pendingAssistantIds: string[] = [];
  let pendingMessages: PersistedChatMessage[] = [];

  const counts: Required<
    Omit<
      NonNullable<RemoteControlChatTurnGroup['summary']>,
      'thinkingCount' | 'messageCount'
    >
  > = {
    bashCount: 0,
    readCount: 0,
    editCount: 0,
    writeCount: 0,
    planCount: 0,
    grepCount: 0,
    globCount: 0,
    todoCount: 0,
    webCount: 0,
    agentCount: 0,
    askUserCount: 0,
    scriptOutputCount: 0,
    claudeCount: 0,
    watcherCount: 0,
    canopyCount: 0,
    graphCount: 0,
    computerUseCount: 0,
    otherCount: 0,
  };

  const resetCounts = (): void => {
    counts.bashCount = 0;
    counts.readCount = 0;
    counts.editCount = 0;
    counts.writeCount = 0;
    counts.planCount = 0;
    counts.grepCount = 0;
    counts.globCount = 0;
    counts.todoCount = 0;
    counts.webCount = 0;
    counts.agentCount = 0;
    counts.askUserCount = 0;
    counts.scriptOutputCount = 0;
    counts.claudeCount = 0;
    counts.watcherCount = 0;
    counts.canopyCount = 0;
    counts.graphCount = 0;
    counts.computerUseCount = 0;
    counts.otherCount = 0;
  };

  const flush = (): void => {
    if (!pendingUserMessageId) return;
    const finalMessageIds =
      pendingAssistantIds.length > 0 ? [pendingAssistantIds.slice(-1)[0]] : [];
    const intermediateMessageIds =
      pendingAssistantIds.length > 1 ? pendingAssistantIds.slice(0, -1) : [];
    const summary: RemoteControlChatTurnGroup['summary'] = {};
    if (counts.bashCount > 0) summary.bashCount = counts.bashCount;
    if (counts.readCount > 0) summary.readCount = counts.readCount;
    if (counts.editCount > 0) summary.editCount = counts.editCount;
    if (counts.writeCount > 0) summary.writeCount = counts.writeCount;
    if (counts.planCount > 0) summary.planCount = counts.planCount;
    if (counts.grepCount > 0) summary.grepCount = counts.grepCount;
    if (counts.globCount > 0) summary.globCount = counts.globCount;
    if (counts.todoCount > 0) summary.todoCount = counts.todoCount;
    if (counts.webCount > 0) summary.webCount = counts.webCount;
    if (counts.agentCount > 0) summary.agentCount = counts.agentCount;
    if (counts.askUserCount > 0) summary.askUserCount = counts.askUserCount;
    if (counts.scriptOutputCount > 0) {
      summary.scriptOutputCount = counts.scriptOutputCount;
    }
    if (counts.claudeCount > 0) summary.claudeCount = counts.claudeCount;
    if (counts.watcherCount > 0) summary.watcherCount = counts.watcherCount;
    if (counts.canopyCount > 0) summary.canopyCount = counts.canopyCount;
    if (counts.graphCount > 0) summary.graphCount = counts.graphCount;
    if (counts.computerUseCount > 0) {
      summary.computerUseCount = counts.computerUseCount;
    }
    if (counts.otherCount > 0) summary.otherCount = counts.otherCount;
    groups.push({
      userMessageId: pendingUserMessageId,
      intermediateMessageIds,
      finalMessageIds,
      files: collectTurnFiles(
        mergeToolResults(reorderMessagesForDisplay(pendingMessages)),
      ),
      ...(Object.keys(summary).length > 0 ? { summary } : {}),
    });
    pendingUserMessageId = null;
    pendingAssistantIds = [];
    pendingMessages = [];
    resetCounts();
  };

  for (const message of tab.messages) {
    if (message.role === 'user') {
      flush();
      pendingUserMessageId = message.id;
      continue;
    }
    if (!pendingUserMessageId) continue;
    pendingMessages.push(message);
    pendingAssistantIds.push(message.id);
    for (const block of message.blocks) {
      if (block.type !== 'tool_use') continue;
      const family = getRemoteControlChatToolFamily(block.toolName);
      switch (family) {
        case 'bash':
          counts.bashCount += 1;
          break;
        case 'read':
          counts.readCount += 1;
          break;
        case 'edit':
          counts.editCount += 1;
          break;
        case 'write':
          if (!isPlanFileWrite(block.toolName, block.input)) {
            counts.writeCount += 1;
          }
          break;
        case 'plan':
          counts.planCount += 1;
          break;
        case 'grep':
          counts.grepCount += 1;
          break;
        case 'glob':
          counts.globCount += 1;
          break;
        case 'todo':
          counts.todoCount += 1;
          break;
        case 'web':
          counts.webCount += 1;
          break;
        case 'agent':
          counts.agentCount += 1;
          break;
        case 'ask-user':
          counts.askUserCount += 1;
          break;
        case 'script-output':
          counts.scriptOutputCount += 1;
          break;
        case 'claude':
          counts.claudeCount += 1;
          break;
        case 'watcher':
          counts.watcherCount += 1;
          break;
        case 'canopy':
          counts.canopyCount += 1;
          break;
        case 'graph':
          counts.graphCount += 1;
          break;
        case 'computer-use':
          counts.computerUseCount += 1;
          break;
        default:
          counts.otherCount += 1;
      }
    }
  }
  flush();
  return groups.length > 0 ? groups : undefined;
}

function summarizePluginSelections(
  selections: ChatTabPluginSelections | undefined,
): RemoteControlChatSummaryPluginSelections | undefined {
  if (!selections) {
    return undefined;
  }
  return {
    collectionIds: selections.collectionIds,
    skillCount: selections.skillRefs.length,
    pluginCount: selections.pluginRefs.length,
    mcpServerCount: selections.mcpServerRefs?.length ?? 0,
  };
}

function detailPluginSelections(
  selections: ChatTabPluginSelections | undefined,
): RemoteControlChatTabPluginSelections | undefined {
  if (!selections) {
    return undefined;
  }
  return {
    collectionIds: selections.collectionIds,
    skillRefs: selections.skillRefs,
    pluginRefs: selections.pluginRefs,
    ...(selections.mcpServerRefs
      ? { mcpServerRefs: selections.mcpServerRefs }
      : {}),
  };
}

type ScheduledMessageChatIdentity = {
  workspaceId: string;
  worktreeId: string;
  chatId: string;
};

type ScheduledMessageSummaryContext = {
  scheduledMessagesIndex:
    | ReadonlyMap<string, RemoteControlChatScheduledMessages>
    | undefined;
  scheduledMessageChatKey: (identity: ScheduledMessageChatIdentity) => string;
};

async function getScheduledMessageSummaryContext(): Promise<ScheduledMessageSummaryContext> {
  const { getAutomationsService, scheduledMessageChatKey } =
    await import('../automations/service');
  return {
    scheduledMessagesIndex:
      await getAutomationsService().getScheduledMessagesIndex(),
    scheduledMessageChatKey,
  };
}

function chatSummaryEntity(input: {
  workspaceId: string;
  worktreeId: string;
  tab: PersistedChatTab;
  active: boolean;
  order: number;
  pendingQuestions?: readonly PersistedPendingQuestion[];
  scheduledMessagesIndex?: ReadonlyMap<
    string,
    RemoteControlChatScheduledMessages
  >;
  scheduledMessageChatKey?: (identity: ScheduledMessageChatIdentity) => string;
  daemon: SessionDaemonChatScope;
  daemonPlan: DaemonPlanSummaryFields;
}): RemoteControlChatSummaryEntity {
  const inputSession = getInputSession(
    input.workspaceId,
    input.worktreeId,
    input.tab.id,
  );
  const steeringCapabilities = inputSession?.getSteeringCapabilities?.();
  const queueSnapshot = daemonChatQueue(input.daemon, input.tab.id);
  const queuedMessages =
    queueSnapshot?.queue.map((message) => ({
      id: message.id,
      text: message.text,
      origin: message.origin,
      promptSource: message.promptSource,
      ...(message.autoResume ? { autoResume: message.autoResume } : {}),
      supersedesUserMessageId: message.supersedesUserMessageId,
      enqueuedAtMs: message.enqueuedAtMs,
      attachmentEditsPreservePayload: true,
      ...(message.turnPhase !== undefined
        ? { turnPhase: message.turnPhase }
        : {}),
      ...(message.retryable === true ? { retryable: true } : {}),
      ...(message.retryBlockedReason
        ? { retryBlockedReason: message.retryBlockedReason }
        : {}),
      ...(message.heldUntilRetry ? { heldUntilRetry: true as const } : {}),
      ...(message.editLocked === true ? { editLocked: true } : {}),
      ...(message.forceLocked === true ? { forceLocked: true } : {}),
      ...(message.canSteer === true ? { canSteer: true } : {}),
      ...(message.agentSent ? { agentSent: message.agentSent } : {}),
      ...(message.steerBlockedByCapabilityChange === true
        ? { steerBlockedByCapabilityChange: true }
        : {}),
      ...queuedMessageWaitingFields(message),
      ...(message.fileReferences?.length ||
      message.attachmentPaths?.length ||
      message.attachmentPromptContexts?.length
        ? { hasAttachments: true }
        : {}),
    })) ?? [];
  const activeTurnSession = getActiveSessionInfos(
    input.workspaceId,
    input.worktreeId,
  ).find((session) => session.chatId === input.tab.id && session.turnActive);
  const canonicalTurn = input.daemon.turnByChatId[input.tab.id];
  const turnActive = summaryTurnActive(
    activeTurnSession !== undefined ||
      daemonChatTurnActive(input.daemon, input.tab.id) ||
      input.daemon.runningMessageIds?.[input.tab.id] !== undefined,
    canonicalTurn?.phase,
  );
  const turnStartedAt =
    activeTurnSession?.turnStartedAt ??
    (canonicalTurn?.phase === 'foreground'
      ? canonicalTurn.startedAtMs
      : undefined);
  const turnElapsedMs = !turnActive
    ? undefined
    : (activeTurnSession?.turnElapsedMs ??
      (turnStartedAt !== undefined
        ? Math.max(0, Date.now() - turnStartedAt)
        : undefined));
  const backgroundTasks = canonicalTurn
    ? sessionChatBackgroundTasks(canonicalTurn)
    : undefined;
  const lastMessageAt = input.tab.transcript
    ? input.tab.transcript.lastMessageAt
    : input.tab.messages[input.tab.messages.length - 1]?.timestamp;
  const usageLimitBanner = input.tab.llmProviderUsageLimitBanner;
  const usageLimit =
    usageLimitBanner !== undefined &&
    persistedTabProvider(input.tab) !== 'antigravity' &&
    input.tab.dismissedLlmProviderUsageLimitBannerKey !==
      usageLimitBanner.dismissKey
      ? {
          provider: usageLimitBanner.provider,
          ...(usageLimitBanner.message
            ? { message: usageLimitBanner.message }
            : {}),
          ...(usageLimitBanner.resetsAt !== undefined
            ? { resetsAt: usageLimitBanner.resetsAt }
            : {}),
          dismissKey: usageLimitBanner.dismissKey,
        }
      : undefined;
  const chatTurnGroups = deriveChatTurnGroups(input.tab);
  const lastTurnEnd = projectRemoteControlLastTurnEnd(input.tab);
  const normalizedPluginSelections = input.tab.pluginSelections
    ? normalizePluginSelections(input.tab.pluginSelections)
    : undefined;
  const pluginSelections = summarizePluginSelections(
    normalizedPluginSelections,
  );
  const pluginSelectionsDetail = detailPluginSelections(
    normalizedPluginSelections,
  );
  return {
    localId: input.tab.id,
    chatId: input.tab.id,
    scope: 'worktree',
    hasUnread: input.tab.unread === true,
    queuedMessages,
    ...(queueSnapshot?.waitingDelegationIds === undefined
      ? {}
      : { waitingDelegationIds: queueSnapshot.waitingDelegationIds }),
    steeringCapabilities,
    inputDelivery: inputDeliveryViews(
      input.tab.inputDelivery,
      steeringCapabilities,
    ),
    workspaceLocalId: input.workspaceId,
    worktreeLocalId: input.worktreeId,
    title: input.tab.title,
    ...(input.tab.customTitle !== undefined
      ? { customTitle: input.tab.customTitle }
      : {}),
    description: input.tab.description,
    turnActive,
    ...(turnElapsedMs !== undefined ? { turnElapsedMs } : {}),
    ...(activeTurnSession?.settingApplication
      ? { settingApplication: { ...activeTurnSession.settingApplication } }
      : {}),
    ...(turnActive && activeTurnSession?.turnSettings
      ? { turnSettings: { ...activeTurnSession.turnSettings } }
      : {}),
    ...(canonicalTurn ? { turnPhase: canonicalTurn.phase } : {}),
    ...(backgroundTasks !== undefined ? { backgroundTasks } : {}),
    awaitingApproval: hasPendingApprovalForChat({
      projectId: input.workspaceId,
      worktreeId: input.worktreeId,
      chatId: input.tab.id,
    }),
    ...(canonicalTurn
      ? {
          ...(input.scheduledMessagesIndex && input.scheduledMessageChatKey
            ? {
                scheduledMessages: input.scheduledMessagesIndex.get(
                  input.scheduledMessageChatKey({
                    workspaceId: input.workspaceId,
                    worktreeId: input.worktreeId,
                    chatId: input.tab.id,
                  }),
                ) ?? { count: 0 },
              }
            : {}),
        }
      : {}),
    ...(canonicalTurn
      ? {
          backgroundDelegations:
            canonicalTurn.background.delegations.live +
            canonicalTurn.background.delegations.queued,
        }
      : {}),
    ...(usageLimit ? { usageLimit } : {}),
    ...(input.tab.providerType === 'opencode' ||
    input.tab.model?.startsWith('opencode:')
      ? {
          usage: {
            model: input.tab.model,
            opencodeReportedUsage:
              input.tab.usage?.opencodeReportedUsage ?? null,
          },
        }
      : {}),
    ...(input.tab.usage?.reportedTurnUsage !== undefined
      ? {
          usage: {
            model: input.tab.model,
            reportedTurnUsage: input.tab.usage.reportedTurnUsage,
          },
        }
      : {}),
    ...(input.order >= 0 ? { order: input.order } : {}),
    createdAt: input.tab.createdAt,
    lastMessageRole: chatLastMessageRole(input.tab),
    lastMessageAt:
      lastMessageAt !== undefined
        ? new Date(lastMessageAt).toISOString()
        : input.tab.createdAt,
    messageCount:
      input.tab.transcript?.messageCount ??
      input.tab.transcript?.committedMessageCount ??
      input.tab.messages.length,
    modelLabel: input.tab.model
      ? getModelDisplayName(input.tab.model)
      : undefined,
    providerType: input.tab.providerType,
    executionHarness: runningHarnessOf(input.tab),
    ...(input.tab.claudeConnectorAvailability
      ? { claudeConnectorAvailability: input.tab.claudeConnectorAvailability }
      : {}),
    modelHarnessLocked:
      hasChatContinuationSession(input.tab) ||
      (input.tab.transcript?.messageCount ??
        input.tab.transcript?.committedMessageCount ??
        input.tab.messages.length) > 0 ||
      queuedMessages.length > 0 ||
      turnActive,

    selectedRepoId: input.tab.selectedRepoId,
    active: input.active,
    planMode: input.tab.planMode,
    forkContext: input.tab.forkedFrom?.modelContext ?? null,
    ...input.daemonPlan,

    thinkingLevel:
      input.tab.modelConfig?.thinkingLevel ?? input.tab.thinkingLevel,
    fastMode: input.tab.modelConfig?.fastMode,
    speed: readCodexSpeedRecord(input.tab.modelConfig),
    model: input.tab.model,
    ...(input.tab.modelSelectionMode === 'auto'
      ? { modelSelectionMode: 'auto' as const }
      : {}),
    ...(isDesktopModelRoutingSupported()
      ? { modelRoutingSupported: true as const }
      : {}),
    providerAvailability: peekRemoteControlProviderAvailability(),
    ...(pluginSelections ? { pluginSelections } : {}),
    ...(pluginSelectionsDetail ? { pluginSelectionsDetail } : {}),
    ...unreadPluginSelections(input.tab),
    ...answeredToolsPermission(input.tab),
    ...(chatTurnGroups ? { chatTurnGroups } : {}),
    ...(lastTurnEnd ? { lastTurnEnd } : {}),
    ...(input.pendingQuestions !== undefined
      ? {
          pendingQuestions: projectRemoteControlQuestionStates(
            input.tab.id,
            input.pendingQuestions,
          ),
        }
      : {}),
  };
}

export function assertWorktreeChatSendNotSplitLocked(
  projectId: string,
  worktreeId: string,
): NonNullable<ReturnType<typeof resolveWorktreeTargetIds>> {
  const splitLockTarget = resolveWorktreeTargetIds(projectId, worktreeId);
  if (!splitLockTarget) {
    throw new Error('Managed chat target could not be resolved.');
  }
  assertNotSplitLocked(
    splitLockTarget.projectId,
    splitLockTarget.worktreeId,
    'sending a chat message',
  );
  return splitLockTarget;
}

function reusableChatFacts(tab: PersistedChatTab): ReusableChatFacts {
  return {
    kind: tab.kind ?? 'chat',
    messageCount: chatTabMessageCount(tab),
    interfaceMode: tab.interfaceMode,
    model: tab.model,
    defaultStampModel: tab.defaultStampModel,
    harness: tab.executionHarness ?? tab.providerType,
    ...(tab.modelExplicitlyChosen === undefined
      ? {}
      : { modelExplicitlyChosen: tab.modelExplicitlyChosen }),
    ...(tab.billingExplicitlyChosen === undefined
      ? {}
      : { billingExplicitlyChosen: tab.billingExplicitlyChosen }),
  };
}

export function isReusableEmptyChat(
  chat: Pick<ReusableChatFacts, 'kind' | 'messageCount' | 'interfaceMode'>,
): boolean {
  return (
    chat.kind === 'chat' &&
    chat.messageCount === 0 &&
    !isTerminalBackedInterfaceMode(
      getEffectiveClaudeChatInterfaceMode(chat.interfaceMode),
    )
  );
}

function isReusableEmptyChatTab(tab: PersistedChatTab): boolean {
  return isReusableEmptyChat({
    kind: tab.kind ?? 'chat',
    messageCount: chatTabMessageCount(tab),
    interfaceMode: tab.interfaceMode,
  });
}

export function isInheritedAntigravityChat(chat: ReusableChatFacts): boolean {
  return (
    chat.model !== undefined &&
    chat.model === chat.defaultStampModel &&
    chat.harness === 'antigravity' &&
    !chat.modelExplicitlyChosen &&
    !chat.billingExplicitlyChosen &&
    isReusableEmptyChat(chat)
  );
}

export function isInheritedAntigravityDraft(tab: PersistedChatTab): boolean {
  return isInheritedAntigravityChat(reusableChatFacts(tab));
}

export async function resolveWorktreeChatApprovalPolicy(
  target: Pick<ChatSendMessageRequest, 'projectId' | 'worktreeId' | 'chatId'>,
): Promise<{
  mode: ApprovalMode;
  tabMode?: ApprovalMode;
  sessionRules: ApprovalRule[];
  root?: string;
  selectedRepoId?: string;
}> {
  const resolved = resolveWorktreeTargetIds(
    target.projectId,
    target.worktreeId,
  );
  const readLiveTab = async (): Promise<PersistedChatTab | undefined> =>
    (
      await readChatTabsFile(target.projectId, target.worktreeId, {
        chatIds: [target.chatId],
      })
    ).tabs.find((candidate) => candidate.id === target.chatId);
  const readArchivedTab = async (): Promise<PersistedChatTab | undefined> =>
    (
      await readChatArchivesFile(target.projectId, target.worktreeId, {
        chatIds: [],
      })
    ).archived.find((entry) => entry.tab.id === target.chatId)?.tab;
  const tab = isChatStateConstructionAdmitted()
    ? ((await readLiveTab()) ??
      (await readArchivedTab()) ??
      (await readLiveTab()))
    : await readDaemonApprovalChat(target);
  const mode = await resolvePersistedApprovalMode(
    resolved?.projectId ?? target.projectId,
    resolved?.worktreeId ?? target.worktreeId,
    clampToLiveApprovalMode(
      target.projectId,
      target.worktreeId,
      target.chatId,
      tab?.approvalMode,
    ),
  );
  const root = resolveChatExecutionRoot(target, tab?.selectedRepoId);
  return {
    mode,
    ...(tab?.approvalMode ? { tabMode: tab.approvalMode } : {}),
    sessionRules: tab?.sessionApprovalRules ?? [],
    ...(root ? { root } : {}),
    ...(tab?.selectedRepoId ? { selectedRepoId: tab.selectedRepoId } : {}),
  };
}

export function resolveChatExecutionRoot(
  target: Pick<ChatSendMessageRequest, 'projectId' | 'worktreeId'>,
  selectedRepoId: string | undefined,
): string | undefined {
  try {
    return resolveWorktreeCwd(
      target.projectId,
      target.worktreeId,
      selectedRepoId,
    );
  } catch {
    return undefined;
  }
}

export async function listTerminalDrivenChatIds(
  {
    projectId,
    worktreeId,
  }: Pick<ChatSendMessageRequest, 'projectId' | 'worktreeId'>,
  chatIds: readonly string[],
): Promise<string[]> {
  const driven = await Promise.all(
    chatIds.map(async (chatId) =>
      (await isDaemonChatTerminalDriven({ projectId, worktreeId, chatId }))
        ? [chatId]
        : [],
    ),
  );
  return driven.flat();
}

export function isWorktreeChatMessageCommitted(
  target: Pick<ChatSendMessageRequest, 'projectId' | 'worktreeId' | 'chatId'>,
  messageId: string,
): Promise<boolean> {
  if (!isChatStateConstructionAdmitted())
    return import('../canopy-runtime/daemon-chat-message-lookup').then(
      ({ daemonChatHoldsMessage }) => daemonChatHoldsMessage(target, messageId),
    );
  return getChatStateService().hasTranscriptMessage(
    { projectId: target.projectId, worktreeId: target.worktreeId },
    target.chatId,
    messageId,
  );
}

type SendFromApp = (
  message: TrustedWorktreeChatSendRequest,
) => Promise<{ ok: true; chatId: string }>;

export async function sendWorktreeChatMessage(
  request: TrustedWorktreeChatSendRequest,
  options: ChatServiceOptions = {},
): Promise<{ ok: true; chatId: string }> {
  const sendFromApp: SendFromApp = async (message) => {
    const send = await storedRouteFacts(message, options.sender);
    if (!isMainHostedForwardRoute({ send }))
      throw canopyCapabilityUnavailableError(
        'This message cannot be sent to this chat here yet. Nothing was sent.',
      );
    return withMainHostedChatReads(message, () =>
      sendWorktreeChatMessageNow(message, options, sendFromApp),
    );
  };
  return sendFromApp(request);
}

async function withSendModelPin(
  request: TrustedWorktreeChatSendRequest,
  existingTab: PersistedChatTab | undefined,
  storedModel: ChatModel | undefined,
  chatId: string,
): Promise<TrustedWorktreeChatSendRequest> {
  const { resolveSendModelPin } = await import('../agents/agent-default-model');
  const sendModelPin = await resolveSendModelPin(
    request.projectId,
    storedModel,
    request.model ?? undefined,
    {
      worktreeId: request.worktreeId,
      chatId,
      executionHarness:
        request.model && request.model !== existingTab?.model
          ? getExecutionHarnessForModel(request.model)
          : existingTab?.executionHarness,
    },
  );
  if (sendModelPin === undefined) return request;
  return {
    ...request,
    model: sendModelPin,
    providerType: getProviderForModel(sendModelPin) ?? request.providerType,
    executionHarness:
      existingTab?.executionHarness === undefined
        ? resolveFreshPinHarness(sendModelPin, { intent: 'send-preparation' })
        : getExecutionHarnessForModel(sendModelPin),
  };
}

async function sendWorktreeChatMessageNow(
  request: TrustedWorktreeChatSendRequest,
  options: ChatServiceOptions,
  sendFromApp: SendFromApp,
): Promise<{ ok: true; chatId: string }> {
  const { canCommit, beforeCommit } = options;
  assertChatPairingAuthorized(canCommit);
  beforeCommit?.();
  const turnDispatchTiming = new TurnDispatchTiming();
  if (
    'watcherFired' in request &&
    request.watcherFired &&
    'watcherDeliveryId' in request &&
    request.watcherDeliveryId
  )
    await assertWatcherDeliveryIngress(request);
  options.admissionSignal?.throwIfAborted();
  const resumeCleanupBefore = Date.now();
  validateId(request.projectId, 'projectId');
  validateId(request.worktreeId, 'worktreeId');
  if (request.chatId) validateId(request.chatId, 'chatId');
  if (request.userMessageId) validateId(request.userMessageId, 'userMessageId');
  validateOptionalRepoId(request.selectedRepoId, 'selectedRepoId');
  assertChatScopeAcceptsTurns(request.projectId, request.worktreeId);
  if ('activePlan' in request) parseChatActivePlanContext(request.activePlan);
  const splitLockTarget = assertWorktreeChatSendNotSplitLocked(
    request.projectId,
    request.worktreeId,
  );

  if (!options.preserveTransientRetry && request.chatId) {
    cancelTransientRetryForChat(
      {
        projectId: request.projectId,
        worktreeId: request.worktreeId,
        chatId: request.chatId,
      },
      'manual-send',
    );
  }

  if (isBotProjectId(request.projectId)) {
    if (
      request.projectId === APP_ADVISOR_PROJECT_ID &&
      request.worktreeId === APP_ADVISOR_WORKTREE_ID
    ) {
      throw new Error('App Advisor legacy global chats are read-only.');
    }
    const botId = botIdForProjectId(request.projectId);
    let primaryScope = false;
    if (
      botId !== null &&
      request.chatId != null &&
      request.worktreeId === BOT_PRIMARY_SCOPE_ID
    ) {
      const { isBotHomeSendChat } = await import('../bots/bot-chat-scope');
      primaryScope = await isBotHomeSendChat(
        request.projectId,
        botId,
        request.chatId,
      );
    }
    if (!primaryScope) {
      const entryIds = await listWorkEntryIds(request.projectId);
      if (!entryIds.includes(request.worktreeId)) {
        throw new Error(
          `Unknown App Advisor Work Entry ${request.worktreeId}.`,
        );
      }
    }
  }

  const tabsFile = await readChatTabsFile(
    request.projectId,
    request.worktreeId,
    { chatIds: [] },
  );
  const reusedEmptyTab =
    request.chatId == null
      ? tabsFile.tabs.find(isReusableEmptyChatTab)
      : undefined;
  let existingTab =
    request.chatId != null
      ? tabsFile.tabs.find((tab) => tab.id === request.chatId)
      : reusedEmptyTab;
  if (reusedEmptyTab) {
    const selected = await readChatTabsFile(
      request.projectId,
      request.worktreeId,
      { chatIds: [reusedEmptyTab.id] },
    );
    existingTab = selected.tabs.find((tab) => tab.id === reusedEmptyTab.id);
  }
  const chatId = existingTab?.id ?? request.chatId ?? randomUUID();
  const storedModel = existingTab?.model ?? undefined;
  const storedMessageCount =
    existingTab?.transcript?.messageCount ??
    existingTab?.transcript?.committedMessageCount ??
    existingTab?.messages.length ??
    0;
  if (
    request.chatId != null &&
    request.model == null &&
    existingTab &&
    storedModel !== undefined &&
    existingTab.modelSelectionMode !== 'auto' &&
    !(
      'modelSelectionMode' in request && request.modelSelectionMode === 'auto'
    ) &&
    !('useLiveSessionSettings' in request && request.useLiveSessionSettings)
  ) {
    const storedProvider = getProviderForModel(storedModel);
    if (
      storedProvider !== undefined &&
      (request.providerType == null ||
        request.providerType === storedProvider) &&
      (storedMessageCount > 0 ||
        (storedProvider === 'ollama' &&
          existingTab.modelExplicitlyChosen === true))
    ) {
      request = {
        ...request,
        model: storedModel,
        providerType: storedProvider,
      };
    }
  }
  request = await withSendModelPin(request, existingTab, storedModel, chatId);
  const clearStaleEmptyTabModel =
    existingTab?.model != null &&
    storedMessageCount === 0 &&
    request.model == null &&
    !(
      existingTab.modelExplicitlyChosen === true &&
      getProviderForModel(existingTab.model) !== undefined
    );
  const clearStaleUnroutableTabModel =
    existingTab?.model != null &&
    request.model == null &&
    hasHydratedModelRegistry() &&
    hasHydratedGatewayCatalog() &&
    getProviderForModel(existingTab.model) === undefined;
  const clearStaleTabModel =
    clearStaleEmptyTabModel || clearStaleUnroutableTabModel;
  if (clearStaleUnroutableTabModel && existingTab) {
    const sanitized = { ...request };
    if (
      sanitized.sdkSessionId !== undefined &&
      sanitized.sdkSessionId === existingTab.sdkSessionId
    ) {
      delete sanitized.sdkSessionId;
      if ('claudeForkSession' in sanitized) {
        delete sanitized.claudeForkSession;
      }
      if ('claudeForkResumeAt' in sanitized) {
        delete sanitized.claudeForkResumeAt;
      }
      if ('claudeForkStartsFresh' in sanitized) {
        delete sanitized.claudeForkStartsFresh;
      }
      if ('claudeForkToolResults' in sanitized) {
        delete sanitized.claudeForkToolResults;
      }
    }
    if (
      'codexReconstructionSeedId' in sanitized &&
      sanitized.codexReconstructionSeedId !== undefined &&
      sanitized.codexReconstructionSeedId ===
        existingTab.codexReconstructionSeedId
    ) {
      delete sanitized.codexReconstructionSeedId;
    }
    if (
      'executionHarness' in sanitized &&
      sanitized.executionHarness !== undefined &&
      sanitized.executionHarness === existingTab.executionHarness
    ) {
      delete sanitized.executionHarness;
    }
    if (
      sanitized.modelConfig !== undefined &&
      JSON.stringify(sanitized.modelConfig) ===
        JSON.stringify(existingTab.modelConfig)
    ) {
      delete sanitized.modelConfig;
    }
    request = sanitized;
  }
  const startsNewTrackedChat = !existingTab || storedMessageCount === 0;
  const appAdvisorSurfaces = isBotProjectId(request.projectId)
    ? options.appAdvisorSurfaces
    : undefined;
  if (isBotProjectId(request.projectId) && !appAdvisorSurfaces) {
    throw new Error(
      'Cannot dispatch an App Advisor scheduled message without App Advisor surfaces.',
    );
  }

  const existingTabSource = existingTab?.model
    ? getModelSource(existingTab.model)
    : existingTab?.providerType === 'claude' ||
        existingTab?.providerType === undefined
      ? 'claude-managed'
      : undefined;
  const initiationSource =
    'initiationSource' in request ? request.initiationSource : undefined;
  const requestApprovalMode =
    'approvalMode' in request ? request.approvalMode : undefined;
  const explicitTitle =
    'title' in request
      ? request.title?.trim().slice(0, CHAT_CUSTOM_TITLE_MAX_LENGTH) ||
        undefined
      : undefined;
  const requestSessionApprovalRules =
    'sessionApprovalRules' in request
      ? request.sessionApprovalRules
      : undefined;

  const { executionContext } = options;
  const policyOwner =
    executionContext === undefined
      ? await resolveAiCreditsScopeOwner({
          kind: 'work',
          projectId: request.projectId,
          worktreeId: request.worktreeId,
          ...(request.chatId ? { chatId: request.chatId } : {}),
        })
      : checkedWorkOwner(
          {
            owner: await prepareSessionWorkOwner({
              projectId: request.projectId,
              worktreeId: request.worktreeId,
              chatId,
              executionContext,
            }).owner,
          },
          executionContext,
        );
  const gatewayRoute = options.requiredAccountProxyConnectionId
    ? undefined
    : await resolvePersonalGatewaySendRoute(request.model, {
        owner: () => Promise.resolve(policyOwner),
        projectId: request.projectId,
      });
  if (gatewayRoute) {
    request = {
      ...request,
      model: gatewayRoute.model,
      ...(request.providerType
        ? { providerType: gatewayRoute.providerType ?? request.providerType }
        : {}),
      ...('executionHarness' in request &&
      request.executionHarness !== undefined &&
      gatewayRoute.executionHarness !== undefined
        ? { executionHarness: gatewayRoute.executionHarness }
        : {}),
    };
  }
  if (options.requiredAccountProxyConnectionId) {
    const provider = request.providerType ?? existingTab?.providerType;
    if (
      (provider !== 'claude' && provider !== 'codex') ||
      !(await previewAccountProxySessionRoute({
        harness: provider,
        model: request.model,
        requiredConnectionId: options.requiredAccountProxyConnectionId,
        resolveWorkOwner: () => Promise.resolve(policyOwner),
      }))
    ) {
      throw new Error(
        'The account proxy connection for this continuation is unavailable.',
      );
    }
    if (
      existingTab &&
      existingTabSource === 'claude-managed' &&
      isTerminalBackedInterfaceMode(
        getEffectiveClaudeChatInterfaceMode(existingTab.interfaceMode),
      )
    ) {
      throw new Error(
        'The chat interface changed while this continuation was paused.',
      );
    }
  }
  if (
    request.model &&
    (await isModelBlockedByStoredPolicy(request.model, policyOwner))
  ) {
    throw new Error('This model is blocked by your organization policy.');
  }
  await assertTurnModelGatewayRoute(
    request.model,
    request.providerType ??
      (request.model ? getProviderForModel(request.model) : undefined),
    policyOwner,
    'before-save',
  );

  const billingJudgedModel = request.model;
  if (billingJudgedModel) {
    const billingRefusal = await turnDispatchTiming.measure(
      'auth_preflight',
      () =>
        resolveSendBillingRefusal({
          concreteModel: billingJudgedModel,
          credentialScope: {
            workspaceId: request.projectId,
            ...(executionContext === undefined
              ? {
                  workOwnerSession: {
                    projectId: request.projectId,
                    worktreeId: request.worktreeId,
                    chatId,
                  },
                }
              : { workOwner: policyOwner }),
          },
        }),
    );
    if (
      billingRefusal instanceof SendCreditsRefusedError &&
      request.userMessageId
    )
      noteSendCreditsRefusal(request.userMessageId, billingRefusal.credits);
    if (billingRefusal !== null) throw billingRefusal;
  }

  const authRequest =
    'useLiveSessionSettings' in request && request.useLiveSessionSettings
      ? {
          ...request,
          ...liveSessionSettingsOverlay({
            projectId: request.projectId,
            worktreeId: request.worktreeId,
            chatId,
          }),
        }
      : request;
  await turnDispatchTiming.measure('auth_preflight', () =>
    assertTurnAuthDependencies({
      target: turnAuthTarget(
        'automationName' in request || 'automationDispatch' in request
          ? request
          : {},
        {
          projectId: request.projectId,
          worktreeId: request.worktreeId,
          chatId,
        },
      ),
      send: authRequest,
      ...(authRequest.pluginSelections
        ? { pluginSelections: authRequest.pluginSelections }
        : {}),
      ...(authRequest.providerType
        ? { providerType: authRequest.providerType }
        : {}),
    }),
  );

  const isPipelineEditorTarget = isPipelineEditorChatScope(
    request.projectId,
    request.worktreeId,
  );
  if (!isBotProjectId(request.projectId) && !isPipelineEditorTarget) {
    void latchFirstTaskSubmitted(new Date().toISOString());
  }

  const userMessageId = request.userMessageId ?? randomUUID();
  const trustedAgentRequest =
    'agentSenderProvenance' in request && request.agentSenderProvenance
      ? { ...request, chatId, userMessageId }
      : undefined;
  if (trustedAgentRequest)
    await revalidateAgentSenderRequest(trustedAgentRequest, {
      allowMissingTarget: !existingTab,
    });

  const planImplementation = existingTab?.trackedPlanImplementation;
  const implementsPlan =
    planImplementation?.userMessageId === userMessageId &&
    !planImplementation.outcome;
  if (
    existingTab &&
    isTerminalBackedClaudeTab(existingTab) &&
    (initiationSource === 'automation' ||
      trustedAgentRequest !== undefined ||
      implementsPlan)
  ) {
    assertChatPairingAuthorized(canCommit);
    if (
      implementsPlan &&
      'remoteInput' in request &&
      request.remoteInput === true
    )
      throw new TerminalDeliveryRefusedError();
    if (terminalChatSettingsDiffer(existingTab, request))
      throw new Error(TERMINAL_CHAT_SETTINGS_DIFFER_MESSAGE);
    const nativeAutomationInput =
      request.nativeAutomationRunInputId === userMessageId;
    const target = {
      projectId: request.projectId,
      worktreeId: request.worktreeId,
      chatId,
    };
    const ledger = (action: 'retain' | 'cancel'): Promise<boolean> => {
      const input =
        action === 'cancel'
          ? {
              action: 'cancel' as const,
              inputId: userMessageId,
              attemptId: userMessageId,
            }
          : {
              action: 'retain' as const,
              inputId: userMessageId,
              text: request.text,
              ...(nativeAutomationInput
                ? { nativeAutomationRunInputId: userMessageId }
                : {}),
              ...(trustedAgentRequest
                ? { agentSend: trustedAgentRequest }
                : {}),
            };
      return mainHostedTerminalInput({ ...target, userMessageId }, input);
    };
    if (trustedAgentRequest && !nativeAutomationInput) {
      const { assertClaudeTerminalCanOpen } =
        await import('../terminal/claude-terminal-open-check');
      await assertClaudeTerminalCanOpen(target);
    }
    await appAdvisorSurfaces?.ensureAppAdvisorWindow();
    assertChatPairingAuthorized(canCommit);
    if (implementsPlan) {
      const { MAX_TERMINAL_WRITE_BYTES, TerminalServiceError } =
        await import('./terminal-service');
      if (Buffer.byteLength(request.text, 'utf8') > MAX_TERMINAL_WRITE_BYTES)
        throw new TerminalServiceError(
          'invalid_payload',
          'Terminal write exceeds maximum data size',
        );
      assertChatPairingAuthorized(canCommit);
      const { getClaudeTerminalSessionService } =
        await import('../integration/claude-terminal-session-service');
      getClaudeTerminalSessionService().retainPlanImplementationDelivery({
        projectId: request.projectId,
        worktreeId: request.worktreeId,
        chatId,
        userMessageId,
      });
    }
    const scheduledPrompt: ClaudeTerminalScheduledPromptEvent = {
      ...(implementsPlan ? { terminalPlanImplementation: true as const } : {}),
      projectId: request.projectId,
      worktreeId: request.worktreeId,
      chatId,
      userMessageId,
      ...(nativeAutomationInput ? { acceptedInputId: userMessageId } : {}),
      ...('autoResume' in request && request.autoResume
        ? { autoResume: request.autoResume }
        : {}),
      ...(trustedAgentRequest?.agentSenderProvenance &&
      trustedAgentRequest.hiddenContext?.kind === 'agent-sender-context'
        ? {
            acceptedInputId:
              trustedAgentRequest.agentSenderProvenance.acceptedInputId,
            hiddenContext: trustedAgentRequest.hiddenContext,
            agentSent: trustedAgentRequest.agentSent,
          }
        : {}),
      text: request.text,
      ...(request.fileReferences?.length
        ? { fileReferences: request.fileReferences }
        : {}),
      ...(request.attachmentPaths?.length
        ? { attachmentPaths: request.attachmentPaths }
        : {}),
      ...(getAttachmentPromptContexts(request)?.length
        ? { attachmentPromptContexts: getAttachmentPromptContexts(request) }
        : {}),
      ...(request.inputMode ? { inputMode: request.inputMode } : {}),
      ...('automationName' in request && request.automationName
        ? { automationName: request.automationName }
        : {}),
    };
    const getScheduledPromptWindow = isBotProjectId(request.projectId)
      ? options.appAdvisorSurfaces?.getAppAdvisorWindow
      : options.getWindow;
    const presentationKey = presentationChatKey({
      projectId: request.projectId,
      worktreeId: request.worktreeId,
      chatTabId: chatId,
    });
    if (nativeAutomationInput || trustedAgentRequest) {
      assertChatPairingAuthorized(canCommit);
      beforeCommit?.();
      if (!(await ledger('retain'))) throw canopyCapabilityUnavailableError();
    }
    const { leftTerminal } = options;
    if (nativeAutomationInput && leftTerminal)
      noteTerminalHandover({ ...target, userMessageId }, request.text, {
        beforeCommit,
        send: async () => {
          const unsent = await leftTerminal(
            await buildExistingTabDispatchOptions(
              target.projectId,
              target.worktreeId,
              chatId,
            ),
          );
          if (unsent) await sendFromApp(unsent);
        },
      });
    let transportStarted = false;
    const deliver = (): ReturnType<typeof sendToWindowDetailed> => {
      assertChatPairingAuthorized(canCommit);
      beforeCommit?.();
      if (!trustedAgentRequest)
        stageTerminalPresentationTurn(
          presentationKey,
          userMessageId,
          implementsPlan ? 'user' : 'automation',
        );
      const window = (getScheduledPromptWindow ?? getNullWindow)();
      transportStarted = true;
      return sendToWindowDetailed(
        window,
        IPC_CHANNELS.claudeTerminalScheduledPrompt,
        scheduledPrompt,
      );
    };
    let delivery: ReturnType<typeof sendToWindowDetailed>;
    try {
      delivery = trustedAgentRequest
        ? await withAgentSenderAuthority(
            trustedAgentRequest,
            deliver,
            revalidateAgentSenderRequest,
          )
        : deliver();
    } catch (error) {
      if (!transportStarted)
        forgetTerminalHandover({ ...target, userMessageId });
      if (trustedAgentRequest && !nativeAutomationInput && !transportStarted)
        await ledger('cancel');
      if (nativeAutomationInput) {
        if (transportStarted)
          logMainProcessWarn('[chat] Terminal delivery outcome unknown.');
        else {
          cancelTerminalPresentationTurn(presentationKey, userMessageId);
          await ledger('cancel');
        }
      }
      throw error;
    }
    if (!delivery.delivered) {
      forgetTerminalHandover({ ...target, userMessageId });
      cancelTerminalPresentationTurn(presentationKey, userMessageId);
      if (nativeAutomationInput || trustedAgentRequest) await ledger('cancel');
      throw new Error(
        `Cannot deliver a scheduled prompt to a Claude Code terminal chat without a ${BRAND.displayName} window.`,
      );
    }
    options.onTurnAccepted?.();
    if (!options.preserveUsageLimitRegistry)
      await clearUsageLimitedChat(
        {
          projectId: request.projectId,
          worktreeId: request.worktreeId,
          chatId,
        },
        { onlyIfDetectedBefore: resumeCleanupBefore },
      );
    return { ok: true, chatId };
  }

  const savedApprovalMode = await resolvePersistedApprovalMode(
    splitLockTarget.projectId,
    splitLockTarget.worktreeId,
    clampToLiveApprovalMode(
      request.projectId,
      request.worktreeId,
      chatId,
      existingTab ? existingTab.approvalMode : requestApprovalMode,
    ),
  );
  const approvalMode = narrowApprovalMode(
    savedApprovalMode,
    requestApprovalMode,
  );
  const sessionApprovalRules = narrowSessionApprovalRules(
    [],
    requestSessionApprovalRules,
  );
  const echoedExecutionHarness =
    'executionHarness' in request ? request.executionHarness : undefined;
  const existingProviderType =
    existingTab?.providerType ??
    (existingTab?.model ? getProviderForModel(existingTab.model) : undefined);
  const requestedProviderType =
    request.providerType ??
    (request.model ? getProviderForModel(request.model) : undefined);
  const switchesProvider =
    existingProviderType !== undefined &&
    requestedProviderType !== undefined &&
    existingProviderType !== requestedProviderType;
  if (switchesProvider) {
    const sanitized = { ...request };
    if (
      sanitized.model &&
      getProviderForModel(sanitized.model) !== requestedProviderType
    ) {
      if (
        'executionHarness' in sanitized &&
        sanitized.executionHarness !== undefined
      )
        sanitized.executionHarness = resolveFreshPinHarness(sanitized.model, {
          intent: 'send',
          resolved: sanitized.executionHarness,
        });
      delete sanitized.model;
      delete sanitized.modelConfig;
    }
    delete sanitized.sdkSessionId;
    if ('globalInstructionsSnapshot' in sanitized) {
      delete sanitized.globalInstructionsSnapshot;
    }
    if ('claudeForkSession' in sanitized) {
      delete sanitized.claudeForkSession;
    }
    if ('claudeForkResumeAt' in sanitized) {
      delete sanitized.claudeForkResumeAt;
    }
    if ('claudeForkStartsFresh' in sanitized) {
      delete sanitized.claudeForkStartsFresh;
    }
    if ('claudeForkToolResults' in sanitized) {
      delete sanitized.claudeForkToolResults;
    }
    if ('codexReconstructionSeedId' in sanitized) {
      delete sanitized.codexReconstructionSeedId;
    }
    request = sanitized;
  }
  const modelConfig = normalizeRemoteControlChatModelConfig(request);
  const keepsTabRouting = !clearStaleTabModel && !switchesProvider;
  const changedModelHarness =
    request.model && request.model !== existingTab?.model
      ? resolveFreshPinHarness(request.model, { intent: 'send' })
      : undefined;
  const inheritsTabHarness =
    keepsTabRouting &&
    (!request.model ||
      request.model === existingTab?.model ||
      changedModelHarness === undefined);
  const existingExecutionHarness = keepsTabRouting
    ? (existingTab?.executionHarness ??
      (existingTab?.model && inheritsTabHarness
        ? resolveFreshPinHarness(existingTab.model, { intent: 'send' })
        : undefined))
    : undefined;
  const comparedExistingHarness =
    existingExecutionHarness ??
    (keepsTabRouting && !inheritsTabHarness && existingTab?.model
      ? getExecutionHarnessForModel(existingTab.model)
      : undefined);
  const requestedExecutionHarness = request.model
    ? request.model === existingTab?.model
      ? (existingExecutionHarness ??
        resolveFreshPinHarness(request.model, { intent: 'send' }))
      : changedModelHarness
    : undefined;
  const executionHarness =
    requestedExecutionHarness ??
    existingExecutionHarness ??
    (request.model
      ? resolveFreshPinHarness(request.model, { intent: 'send' })
      : undefined);
  if (
    echoedExecutionHarness !== undefined &&
    executionHarness !== undefined &&
    echoedExecutionHarness !== executionHarness
  ) {
    throw new Error(
      `Requested execution harness "${echoedExecutionHarness}" conflicts with the host-owned "${executionHarness}" harness.`,
    );
  }
  await assertWorktreeTurnHarnessAllowed(
    { ...request, chatId, userMessageId },
    () =>
      Promise.resolve(
        executionHarness ??
          requestedProviderType ??
          existingProviderType ??
          'claude',
      ),
  );
  const switchesHarness =
    requestedExecutionHarness !== undefined &&
    comparedExistingHarness !== undefined &&
    requestedExecutionHarness !== comparedExistingHarness;
  const dispatchStartedAt = Date.now();
  const preserveActiveTab =
    options.preserveActiveTab === true ||
    ('preserveActiveTab' in request && request.preserveActiveTab === true);
  const queuedRequest: ChatSendMessageRequest = {
    ...request,
    ...(preserveActiveTab ? { preserveActiveTab: true } : {}),
    chatId,
    userMessageId,
    ...(executionHarness ? { executionHarness } : {}),
  };
  if (appAdvisorSurfaces || isPipelineEditorTarget || queuedRequest.remoteInput)
    throw canopyCapabilityUnavailableError();
  if (withoutEmptyBotOrigins(queuedRequest).botModeOrigins !== undefined)
    throw canopyCapabilityUnavailableError(
      'This message was started by a Bot, which the background service cannot record yet. Nothing was sent.',
    );
  const chatHarness =
    comparedExistingHarness ??
    getSessionExecutionHarness(request.projectId, request.worktreeId, chatId);
  const unnamedSession =
    existingTab !== undefined &&
    chatHarness === undefined &&
    (!isChatTabFieldRead(existingTab, 'sdkSessionId') ||
      existingTab.sdkSessionId !== undefined);
  if (
    initiationSource === 'automation' &&
    (storedMessageCount > 0 || unnamedSession) &&
    (switchesProvider ||
      switchesHarness ||
      (requestedExecutionHarness !== undefined &&
        chatHarness !== undefined &&
        requestedExecutionHarness !== chatHarness))
  )
    throw canopyCapabilityUnavailableError(
      'This scheduled message uses another agent than its chat, which the background service cannot switch to yet. Nothing was sent.',
    );
  if (initiationSource === 'automation' && unnamedSession)
    throw canopyCapabilityUnavailableError(
      'This chat does not say which agent it runs on, so a scheduled message cannot continue it yet. Nothing was sent.',
    );
  const hostedRequest: ChatSendMessageRequest = {
    ...queuedRequest,
    approvalMode,
    sessionApprovalRules,
    modelConfig,
    initiationSource: getRequestInitiationSource(request) ?? 'portal',
    startsNewTrackedChat,
    title:
      existingTab &&
      (storedMessageCount > 0 ||
        (explicitTitle === undefined &&
          existingTab.title.trim() !== '' &&
          existingTab.title.trim().toLowerCase() !== 'new chat'))
        ? existingTab.title
        : (explicitTitle ?? firstLineTitle(request.text)),
  };
  const dispatch = async (): Promise<void> => {
    const admission = await prepareMainHostedDispatch(hostedRequest, {
      ...options,
      canCommit,
      beforeCommit,
    });
    if (!('mainHosted' in admission)) return;
    await admission.release();
    throw unrunMessageRefusal();
  };
  if (trustedAgentRequest)
    await withAgentSenderAuthority(
      trustedAgentRequest,
      dispatch,
      revalidateAgentSenderRequest,
    );
  else await dispatch();
  if (!options.preserveUsageLimitRegistry)
    await clearUsageLimitedChat(queuedRequest, {
      onlyIfDetectedBefore: dispatchStartedAt,
    });
  return { ok: true, chatId };
}

async function readCodexPersistentModels(): Promise<ReadonlySet<string>> {
  const catalog = await readCodexSpeedCatalog();
  return new Set(
    catalog.models
      .filter((row) => row.reasoningEfforts?.includes('persistent'))
      .map((row) => row.model),
  );
}

export async function predictChatPersistentRoute(
  target: { projectId: string; worktreeId: string; chatId: string },
  tab: PersistedChatTab,
): Promise<CodexSpeedRouteFacts | undefined> {
  if (
    tab.providerType !== 'codex' ||
    !tab.model ||
    tab.modelSelectionMode === 'auto' ||
    resolveChatMessagingRoute()() === 'daemon'
  )
    return undefined;
  const model = resolveModelAlias(tab.model);
  const models = await readCodexPersistentModels();
  if (!models.has(model)) return undefined;

  return predictCodexSpeedRouteFacts({
    ownerScope: { kind: 'work', ...target },
    workspaceId: target.projectId,
    model,
    modelSelection: 'explicit',
    executionHarness: tab.executionHarness,
    aiCreditsRouting: tab.aiCreditsRouting,
    subscriptionBillingOverride: tab.subscriptionBillingOverride,
  });
}

export async function listWorktreeChatSummaries(input: {
  includePersistent?: boolean;
  workspaceId: string;
  worktreeId: string;
}): Promise<RemoteControlChatSummaryEntity[]> {
  validateId(input.workspaceId, 'workspaceId');
  validateId(input.worktreeId, 'worktreeId');
  const plansRead = readWaitingPlansForSummary({
    projectId: input.workspaceId,
    worktreeId: input.worktreeId,
  });
  const { tabsFile, daemon } = await readSessionChatScope(
    input.workspaceId,
    input.worktreeId,
    undefined,
    { pluginSelections: input.includePersistent === true, askOnce: true },
  );
  if (!daemon) throw chatStateConstructionRefusal();
  const waitingPlans = await plansRead;
  const chatTabs = tabsFile.tabs.filter(
    (tab) => (tab.kind ?? 'chat') === 'chat',
  );
  const { resolveCatalogAgentDefaultModel } =
    await import('../agents/agent-default-model');
  const agentDefaultModel = await resolveCatalogAgentDefaultModel(
    input.workspaceId,
  );
  const scheduledMessageContext = await getScheduledMessageSummaryContext();
  return mapWithConcurrency(chatTabs, 4, async (tab, index) => {
    const owner = await resolveAiCreditsScopeOwner(
      {
        kind: 'work',
        projectId: input.workspaceId,
        worktreeId: input.worktreeId,
        chatId: tab.id,
      },
      { askOnce: true },
    );
    const summary = chatSummaryEntity({
      workspaceId: input.workspaceId,
      worktreeId: input.worktreeId,
      tab,
      active: tab.id === tabsFile.activeTabId,
      order: index,
      pendingQuestions: tabsFile.pendingQuestions ?? [],
      ...scheduledMessageContext,
      daemon,
      daemonPlan: daemonPlanSummaryFields(waitingPlans, tab, 'worktree'),
    });
    return {
      ...summary,
      availableModels: buildProjectedModelCatalog(undefined, {
        cursor: true,
        antigravity: true,
        copilot: true,
        opencode: true,
        owner,
        projectId: input.workspaceId,
        agentDefaultModel,
      }),
      lastMessageRole: chatLastMessageRole(tab),
    };
  });
}
