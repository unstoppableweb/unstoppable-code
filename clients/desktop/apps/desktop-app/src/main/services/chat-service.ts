import type { CodexSpeedRouteFacts } from '@canopy/execution-engine/lib/codex-speed-availability';
import { readCodexSpeedCatalog } from '../model-routing/codex-account-models';
import { predictCodexSpeedRouteFacts } from '@canopy/core-runtime/node/agent/providers/codex';
import { resolveChatMessagingRoute } from '../canopy-runtime/daemon-chat-messaging-route';
import { canopyCapabilityUnavailableError } from '@canopy/core-runtime/runtime/errors';
import {
  daemonHostChatFeatureOf,
  daemonHostSendUnwired,
  type DaemonHostChatFeature,
  type DaemonHostChatInitiator,
} from '../canopy-runtime/daemon-host-chat-send';
import {
  persistentPromptProof,
  refreshPersistentPromptEvidence,
} from '../model-routing/codex-persistent-prompt';
import { chatTabMessageCount } from '@canopy/core-runtime/node/chat/state/services/chat-event-projection';
import type { ReusableChatFacts } from '../project-discovery/runtime-state';
import { TaskChatSettingsUnservedError } from '@canopy/core-runtime/node/chat/host/turn-edges/discovery-errors';
import { isPlanFileWrite } from '@canopy/protocol/plan-tool-input';
import { projectRemoteControlPlanReview } from './remote-control-plan-review';
import { latchFirstTaskSubmitted } from '../notifications/campaigns/activation-signals';
import { requestAppAdvisorPresentation } from '../app-advisor/advisor-presentation';
import { type AutoResumeMetadata } from '@canopy/protocol/remote-control/shell';
import { hasChatContinuationSession } from '@canopy/desktop-shared/lib/chat-model-selection';
import { collectTurnFiles } from '@canopy/desktop-shared/lib/turn-files';
import {
  mergeToolResults,
  reorderMessagesForDisplay,
} from '@canopy/desktop-shared/lib/message-transforms';
import {
  AgentSenderContextError,
  revalidateAgentSenderRequest,
  withAgentSenderAuthority,
} from '../agent-messaging/sender-context';
import {
  getApprovalSettingsRevision,
  getChatApprovalStateRevision,
} from '../approvals/rule-revisions';
import { hasPendingApprovalForChat } from '../approvals/pending-approvals';
import {
  stageTerminalPresentationTurn,
  resolvePresentationSource,
  cancelTerminalPresentationTurn,
  presentationChatKey,
} from '@canopy/desktop-shared/node/lib/presentation-state';
import type { ChatQueueDispatchOptions } from './chat-queue-service';
import { CHAT_CUSTOM_TITLE_MAX_LENGTH } from '@canopy/protocol';
import { closeRejectedSplitAgentStartup } from './split-agent-startup';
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
  ChatResumeStoppedTurnRequest,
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
  CANOPY_ACCEPTED_CLAIMS_CHAT_START_FIELD,
  CANOPY_ACCEPTED_STAGED_PROMPT_FIELD,
  CANOPY_USER_PROMPT_ACCEPTED_EVENT_TYPE,
  IPC_CHANNELS,
  getExecutionHarnessForModel,
  getModelDisplayName,
  getModelSource,
  getProviderForModel,
  resolveModelAlias,
  hasHydratedGatewayCatalog,
  hasHydratedModelRegistry,
  isChatAttachmentPromptKind,
  isInheritingAgentModel,
  isOllamaModel,
  isTerminalBackedInterfaceMode,
  normalizeAgentModelConfig,
  isPipelineEditorChatScope,
} from '@canopy/desktop-shared/types';
import { REMOTE_CONTROL_LABEL } from '@canopy/protocol';
import { resolvePersonalGatewaySendRoute } from '../agents/no-billing-source-refusal';
import {
  awaitAssignmentsForUnpinnedTurn,
  resolveFreshPinHarness,
  withoutUnpinnedHarnessEcho,
} from '../models/fresh-pin-harness';
import { isModelHarnessAssignmentsReadJoinable } from '../models/model-harness-read-state';
import type { RemoteControlChatScheduledMessages } from '@canopy/protocol/remote-control/shell';
import { resolveClaudeForkResumePoint } from '@canopy/desktop-shared/lib/claude-fork-resume-point';
import { readCodexSpeedRecord } from '@canopy/execution-engine/lib/codex-speed';
import { getRemoteControlChatToolFamily } from '@canopy/desktop-shared/lib/remote-control-tool-family';
import { normalizePluginSelections } from '@canopy/execution-engine/lib/plugin-selections-normalization';
import {
  newChatPluginDefaultsStamp,
  pluginSelectionsEqual,
} from '@canopy/desktop-shared/lib/effective-plugin-selections';
import { isUsageInitiationSource } from '@canopy/desktop-shared/lib/turn-utils';
import { summaryTurnActive } from '@canopy/agent-transcript/lib/background-work';
import {
  narrowApprovalMode,
  narrowSessionApprovalRules,
} from '@canopy/desktop-shared/lib/send-approval-narrowing';
import { isModelBlockedByStoredPolicy } from '../lib/model-policy-state';
import { assertTurnModelGatewayRoute } from '../lib/model-gateway-turn';
import { assertBackgroundServiceReachable } from '../agent-runs/background-service-refusal';
import { resolveAiCreditsScopeOwner } from '../agents/work-owner';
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
import type { ConcreteModelCreditsRefusal } from '../lib/default-model-lane-resolver';
import { AI_CREDITS_REFUSED_INPUTS_MAX } from '@canopy/agent-transcript/types';
import type { WorkOwner } from '@canopy/protocol/llm-gateway';
import { serializeWorkspaceContext } from '@canopy/protocol/workspace-context';
import { waitForWorktreeGitSetup } from '../lib/worktree-git-setup';
import { TurnDispatchTiming } from '../lib/turn-dispatch-timing';
import {
  captureChatTurnStop,
  type ChatTurnStopContext,
} from '../lib/chat-turn-cancel';
import { validateId, validateOptionalRepoId } from '../lib/validation';
import { parseChatActivePlanContext } from '../lib/active-plan-instruction';
import {
  readChatTabsFile,
  readChatTranscript,
  readChatLastMessageRole,
} from '../lib/chat-tabs-reader';
import { readChatArchivesFile } from '../lib/chat-archives';
import { chatLastMessageRole } from '../lib/chat-last-message-role';
import {
  daemonChatQueue,
  daemonChatTurnActive,
  readSessionChatScope,
  sessionChatBackgroundTasks,
  sessionChatTurnFromState,
  type SessionDaemonChatScope,
} from './session-chat-scope-reads';
import { isChatStateConstructionAdmitted } from './chat-state-construction-gate';
import { retryableAcceptance } from '../lib/chat-trusted-user-prompt';
import {
  isTerminalBackedClaudeTab,
  persistedTabProvider,
  resolveTerminalDrivenChat,
} from '../lib/terminal-driven-chat';
import { enqueueChatTabMutation } from '../lib/chat-tab-mutation-queue';
import {
  claudeForkSessionIdFromInit,
  consumePersistedClaudeForkSessionMarker,
} from '../lib/claude-fork-session-marker';
import { clearUsageLimitedChat } from '../lib/usage-limited-chats-registry';
import {
  capturePersistedUsageLimitBannerSnapshot,
  clearPersistedUsageLimitBanner,
} from '../lib/chat-usage-limit-cleanup';
import { sendToWindow, sendToWindowDetailed } from '../lib/window-send';
import { peekRemoteControlProviderAvailability } from '../auth/provider-auth-state';
import { buildProjectedModelCatalog } from '../remote-projection/model-catalog-projection';
import { isDesktopModelRoutingSupported } from '../remote-projection/worktree-new-task-controls';
import { REMOTE_CONTROL_CHAT_TRANSCRIPT_MESSAGE_LIMIT } from './chat-transcript-projector';
import { buildAutomationInfoMessage } from './automation-info-message';
import { remoteControlChatTabsCache } from './remote-control-chat-tabs-cache';
import {
  checkWatcherDeliveryIngress,
  WatcherDeliveryHeldError,
  notifyCanonicalChatStarted,
} from '../services/active-chat-input';
import {
  getEffectiveClaudeChatInterfaceMode,
  getPersistedClaudeChatInterfaceMode,
} from '../lib/claude-tui-chats';
import { cancelTransientRetryForChat } from '../lib/transient-error-retry-service';
import { isCoworkWorkspace } from '../lib/workspace-registry';
import {
  classifyInputRequest,
  isGeneratedInputRequest,
} from './chat-input-request-kind';
import { listWorkEntryIds } from '../lib/cowork-work-entries';
import { mapWithConcurrency } from '../lib/concurrency';
import {
  getChatQueueService,
  queuedMessageWaitingFields,
  readCommittedPluginSelections,
} from './chat-queue-service';
import {
  AutoModelRoutingInProgressError,
  isAutoModelRoutingInProgressError,
} from '../model-routing/in-progress-error';
import { applyProviderSwitchToSession } from './chat-provider-sessions';
import { projectRemoteControlQuestionStates } from '../lib/remote-control-question-states';
import { projectRemoteControlLastTurnEnd } from '../lib/remote-control-turn-end';
import { assertNotSplitLocked } from './split-lock-service';
import {
  applyLiveSessionSettings,
  applyRequestModelToLiveSession,
  decideTurnSessionReuse,
  holdsForBackgroundWork,
  liveSessionSettingsOverlay,
  liveSettingsKeepRestrictions,
  livePluginsWithin,
  liveSettingsWithin,
  specialNativeSendHoldsForBackgroundWork,
  TurnHeldForBackgroundWorkError,
} from '../lib/turn-session-reuse';
import {
  resolveWorktreeCwd,
  resolveWorktreeTargetIds,
} from '../lib/resolve-worktree';
import { resolvePersistedApprovalMode } from '../lib/approval-mode-resolution';
import { clampToLiveApprovalMode } from '../approvals/live-approval-modes';
import {
  chatHasNativeBackgroundWork,
  getActiveSessionInfos,
  getSessionTurnSettings,
  turnAccountResolution,
  type AutomationTurnFacts,
} from '@canopy/core-runtime/node/agent/session';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { getChatStateService } from './chat-state-service';
import { buildUserMessage } from './chat-user-prompt-record';
import { requestDesktopSessionSnapshotInvalidation } from './desktop-session-snapshot-invalidation';
import {
  normalizeProviderEventIngestResult,
  type ProviderEventIngestResult,
} from './provider-event-admission';
import type { DispatchWorktreeChatTurnOptions } from '../lib/worktree-chat-turn';
import {
  assertChatPairingAuthorized,
  TerminalDeliveryRefusedError,
  type AuthorizedChatDispatch,
  type ChatPairingCheck,
  type ChatSendBeforeCommitCheck,
} from './chat-dispatch-authorization';
import { getStoppedTurnResumeService } from '@canopy/core-runtime/node/chat/state/services/stopped-turn-resume-service';
import { assertChatScopeAcceptsTurns } from '../lib/retired-chat-scope-guard';
import { isDelegationDeliveryActive } from '@canopy/core-runtime/node/agent/session';
import {
  billedProviderFor,
  effectiveTabAiCreditsRouting,
} from '../agents/effective-ai-credits-routing';

export interface ChatServiceOptions {
  /** Host-only funded Retry attempt; preserves prompt identity with fresh event receipts. */
  creditRetryAttemptId?: string;
  /** Trusted cancellation until provider acceptance; never a DTO or persisted. */
  admissionSignal?: AbortSignal;
  /** Trusted quota continuation: refuse any other billing connection. */
  requiredAccountProxyConnectionId?: string;
  /** Trusted host signal, before post-acceptance persistence; never a DTO. */
  onTurnAccepted?: () => void;
  /** Trusted background lineage; not accepted from frontend request payloads. */
  executionContext?: string;
  getWindow?: () => BrowserWindow | null;
  preserveTransientRetry?: boolean;
  /** A durable resume queue clears this after terminal delivery is confirmed. */
  preserveUsageLimitRegistry?: boolean;
  /** Required when dispatching directly into an existing App Advisor chat. */
  appAdvisorSurfaces?: AppAdvisorToolRuntimeSurfaces;
  /**
   * Keep the scope's current active chat instead of selecting the target,
   * for background sends that must not move the user's visible selection.
   */
  preserveActiveTab?: boolean;
  /**
   * Host-only: the queue already admitted this send, with its dispatch
   * capability when one was issued. Never part of a request or DTO.
   */
  queueDispatch?: { authorization?: AuthorizedChatDispatch; dequeued?: true };
  /** Host-only live pairing check for remote sends; never a DTO or persisted. */
  canCommit?: ChatPairingCheck;
  /** Host-only local source commit guard (for example an automation hold). */
  beforeCommit?: ChatSendBeforeCommitCheck;
  /** Host-only: the queue chose terminal delivery from its own tab read. */
  expectTerminalDelivery?: true;
  /** Host-only: the queue's Stop state, checked right before a terminal send. */
  isStopped?: ChatQueueDispatchOptions['isStopped'];
  /** Host-only: a Run now receipt that commits with this send's acceptance. */
  acceptanceReceipt?: ChatQueueDispatchOptions['acceptanceReceipt'];
}

interface LocalChatDispatchOptions extends ChatServiceOptions {
  emitUserPrompt?: boolean;
  hiddenContinuation?: {
    attemptId: string;
  };
}

export class OllamaRefusedBeforeSaveError extends Error {}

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
let autoModelRoutingDispatcher:
  | ((
      request: ChatSendMessageRequest,
      origin: 'desktop' | 'portal',
      fromQueue: boolean,
      routing: AutoModelRoutingOptions,
    ) => Promise<ChatSendMessageRequest>)
  | undefined;
let sendModelPreparer:
  | ((
      request: ChatSendMessageRequest,
      remote?: { canCommit?: ChatPairingCheck },
    ) => Promise<ChatSendMessageRequest>)
  | undefined;
let queuedAppAdvisorSurfaces: ChatServiceOptions['appAdvisorSurfaces'];

/** Reuse the native entry-point policy and tool context when a host row drains. */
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

/** App Advisor surfaces registered at startup, for sends from non-Advisor callers. */
export function getRegisteredAppAdvisorSurfaces(): ChatServiceOptions['appAdvisorSurfaces'] {
  return queuedAppAdvisorSurfaces;
}

/** The send's pairing check and Stop, which Auto routing honors (CAN-9216). */
export interface AutoModelRoutingOptions {
  canCommit?: ChatPairingCheck;
  isStopped?: () => boolean;
}

/**
 * Register the host-owned Auto resolver at the queue's dispatch boundary.
 * The callback lives in `ipc/chat.ts` so it can reuse the canonical model
 * change path without introducing a chat-service ↔ IPC import cycle.
 */
export function setAutoModelRoutingDispatcher(
  dispatch: (
    request: ChatSendMessageRequest,
    origin: 'desktop' | 'portal',
    fromQueue: boolean,
    routing: AutoModelRoutingOptions,
  ) => Promise<ChatSendMessageRequest>,
): void {
  autoModelRoutingDispatcher = dispatch;
}

/**
 * Register the host-owned step that settles a desktop send's model before its
 * queue row is written, pinning an Agent on the default model on the chat.
 * Lives in `ipc/chat.ts` for the same import-cycle reason as above.
 */
export function setSendModelPreparer(
  prepare: (
    request: ChatSendMessageRequest,
    /** Another device's send: its pin is a remote model change (CAN-8210). */
    remote?: { canCommit?: ChatPairingCheck },
  ) => Promise<ChatSendMessageRequest>,
): void {
  sendModelPreparer = prepare;
}

/**
 * Register the canonical desktop window for worktree-chat event delivery.
 *
 * Host-owned queue dispatch happens outside the originating IPC handler, so it
 * cannot safely recover that window with `BrowserWindow.getAllWindows()[0]`:
 * Electron does not guarantee window ordering and the App Advisor window may
 * occupy that slot. Keep the live accessor supplied by the app shell instead.
 */
export function setWorktreeChatWindowAccessor(
  getWindow: () => BrowserWindow | null,
): void {
  getWorktreeChatWindow = getWindow;
}

/**
 * Settle the renderer's superseded turn before a forced host-queue dispatch
 * opens the replacement turn. The eventual provider cancellation remains
 * authoritative in main; this ordered UI event closes the old visible timer.
 */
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

/**
 * The auth preflight's target for a turn. An automation's turn is judged on
 * what its session loads, without an account an "All projects" fill put in
 * the project (CAN-10104).
 */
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

function acceptedUserPromptData(
  target: Pick<
    ChatSendMessageRequest,
    'projectId' | 'worktreeId' | 'chatId' | 'userMessageId'
  >,
  consumedPendingSystemInstructionIds?: readonly string[],
): {
  type: typeof CANOPY_USER_PROMPT_ACCEPTED_EVENT_TYPE;
  canopy_turn_user_message_id: string;
  canopy_consumed_pending_system_instruction_ids?: string[];
} {
  return {
    type: CANOPY_USER_PROMPT_ACCEPTED_EVENT_TYPE,
    canopy_turn_user_message_id: target.userMessageId,
    ...(consumedPendingSystemInstructionIds?.length
      ? {
          canopy_consumed_pending_system_instruction_ids: [
            ...consumedPendingSystemInstructionIds,
          ],
        }
      : {}),
  };
}

interface AcceptanceFacts {
  /** A guarded send's prompt, written with `:accepted` when its row is missing. */
  stagedPrompt?: Record<string, unknown>;
  /**
   * A `chat.send_message` send claims the chat-start marker as it commits;
   * `defer` leaves it pending when the prompt went into a disposed session.
   */
  claimsChatStart?: boolean | 'defer';
  /** A Run now receipt, durable only once its send is accepted. */
  commandResult?: ChatServiceOptions['acceptanceReceipt'];
}

/**
 * Saves a Run now receipt for a send that was already delivered. The send
 * stands even if this write fails: rethrowing would make queue recovery treat
 * a delivered prompt as undispatched and send it again.
 */
async function recordDeliveredSendReceipt(
  target: Pick<ChatSendMessageRequest, 'projectId' | 'worktreeId' | 'chatId'>,
  receipt: ChatServiceOptions['acceptanceReceipt'],
): Promise<void> {
  if (!receipt) return;
  await getChatStateService()
    .recordCommandReceipt(target, receipt)
    .catch((error: unknown) => {
      logMainProcessWarn(
        '[chat-service] Failed to save the Run now receipt of a delivered send',
        error,
      );
    });
}

async function commitAcceptedUserPrompt(
  target: Pick<
    ChatSendMessageRequest,
    'projectId' | 'worktreeId' | 'chatId' | 'userMessageId'
  >,
  consumedPendingSystemInstructionIds?: readonly string[],
  facts: AcceptanceFacts = {},
): Promise<{
  data: ReturnType<typeof acceptedUserPromptData>;
  applied: boolean;
}> {
  const data = acceptedUserPromptData(
    target,
    consumedPendingSystemInstructionIds,
  );
  const result = await getChatStateService().ingestProviderEventWithResult({
    projectId: target.projectId,
    worktreeId: target.worktreeId,
    chatId: target.chatId,
    data: {
      ...data,
      ...(facts.stagedPrompt
        ? { [CANOPY_ACCEPTED_STAGED_PROMPT_FIELD]: facts.stagedPrompt }
        : {}),
      ...(facts.claimsChatStart
        ? { [CANOPY_ACCEPTED_CLAIMS_CHAT_START_FIELD]: facts.claimsChatStart }
        : {}),
    },
    mutationId: `${target.chatId}:${target.userMessageId}:accepted`,
    turnUserMessageId: target.userMessageId,
    ...(facts.commandResult ? { commandResult: facts.commandResult } : {}),
  });
  // A retried attempt finds `:accepted` already durable, so its receipt
  // needs its own write.
  if (facts.commandResult && result.outcome !== 'applied')
    await getChatStateService().recordCommandReceipt(
      target,
      facts.commandResult,
    );
  // Fired only after the write that claimed the marker is durable.
  if (result.outcome === 'applied' && result.newChatStartedAt)
    await notifyCanonicalChatStarted(
      target,
      target.userMessageId,
      result.newChatStartedAt,
    ).catch(() => undefined);
  return { data, applied: result.outcome === 'applied' };
}

function sendAcceptedUserPrompt(
  getWindow: () => BrowserWindow | null,
  target: Pick<
    ChatSendMessageRequest,
    'projectId' | 'worktreeId' | 'chatId' | 'userMessageId'
  >,
  data: ReturnType<typeof acceptedUserPromptData>,
): void {
  sendToWindow(getWindow(), IPC_CHANNELS.chatEvent, {
    projectId: target.projectId,
    worktreeId: target.worktreeId,
    chatId: target.chatId,
    data,
  });
}

async function emitAcceptedUserPrompt(
  getWindow: () => BrowserWindow | null,
  target: Pick<
    ChatSendMessageRequest,
    'projectId' | 'worktreeId' | 'chatId' | 'userMessageId'
  >,
  consumedPendingSystemInstructionIds?: readonly string[],
  facts?: AcceptanceFacts,
): Promise<void> {
  const { data } = await commitAcceptedUserPrompt(
    target,
    consumedPendingSystemInstructionIds,
    facts,
  );
  sendAcceptedUserPrompt(getWindow, target, data);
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

/**
 * The host's Bot admission for a send (CAN-7400): the same for this
 * computer's windows and Remote Control, which adds no check of its own.
 */
async function assertBotSendScope(
  request: Pick<ChatSendMessageRequest, 'projectId' | 'worktreeId' | 'chatId'>,
): Promise<void> {
  if (!isBotProjectId(request.projectId)) return;
  const { assertBotChatScope } = await import('../bots/bot-chat-scope');
  await assertBotChatScope(request, 'send');
}

/**
 * CAN-9908: core-daemon's chat send for main's own host-initiated sends (a
 * usage-limit Resume, a watcher delivery, a managed delegation message), each
 * as its own feature caller. It answers false only when this computer runs
 * chat turns in process; `ipc/chat.ts` composes it with
 * `createDaemonHostChatSend` over the composer's daemon send.
 */
export type DaemonHostChatSend = (
  request: ChatSendMessageRequest,
  feature: DaemonHostChatFeature,
  initiator: DaemonHostChatInitiator,
) => Promise<boolean>;

let daemonHostChatSend: DaemonHostChatSend | undefined;

export function setDaemonHostChatSend(
  send: DaemonHostChatSend | undefined,
): void {
  daemonHostChatSend = send;
}

/**
 * CAN-9908: under the daemon chat route, hands `request` to core-daemon and
 * never dispatches it in main; answers false only off the daemon route.
 *
 * REFUSED TODAY: every host send carries automation facts the daemon send
 * takes only from a `trustedHostSend` (#15254), which this composition does
 * not name yet, so the route refuses it typed (`host_send_untrusted`,
 * `isDaemonHostSendRefusal`) before any write. A refused Resume stays queued.
 */
export async function sendHostChatThroughDaemon(
  request: ChatSendMessageRequest,
  feature: DaemonHostChatFeature,
  /** From the real sender: another device's send is refused typed. */
  initiator: DaemonHostChatInitiator,
): Promise<boolean> {
  if (resolveChatMessagingRoute()() !== 'daemon') return false;
  if (
    !daemonHostChatSend ||
    !(await daemonHostChatSend(request, feature, initiator))
  )
    throw daemonHostSendUnwired(
      'Chat sends run on the background service, which cannot take this one yet.',
    );
  return true;
}

export async function dispatchLocalWorktreeChatMessage(
  request: ChatSendMessageRequest,
  canCommit?: ChatPairingCheck,
  /** Another device's send its decision passed (CAN-8210). */
  remoteSend = false,
  /**
   * Host-only (CAN-8505): start the turn now or refuse with
   * `ChatTurnBusyError`; never wait in the chat's queue or a setup hold.
   */
  startNowOnly?: true,
  /**
   * CAN-9908: which of main's host features sends this, named by its caller
   * (a usage-limit Resume, a watcher delivery, a managed delegation
   * message). Under the daemon chat route it picks the daemon caller and must
   * match the request's own facts; a send naming none refuses there.
   */
  hostFeature?: DaemonHostChatFeature,
): Promise<void> {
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
  // Refuse a legacy plan chat before a durable queue row is written.
  assertChatScopeAcceptsTurns(request.projectId, request.worktreeId);
  // A Bot turn must name an active Bot and a scope of its own (CAN-7400 F1,
  // F2) before the queue row, the chat or its prompt become durable.
  await assertBotSendScope(request);
  // The active plan rides the request through the host queue unchanged and is
  // resolved against this request's own scope when the turn dispatches.
  parseChatActivePlanContext(request.activePlan);
  // CAN-9908: under the daemon chat route main builds no chat state or queue,
  // and only its own host features send there, each as the caller it names. A
  // start-now-only send has no daemon form yet (the daemon parks a send
  // behind a running turn), and another device's send must never reach the
  // daemon as this computer's user, so both refuse typed; so does a send no
  // host feature owns.
  if (resolveChatMessagingRoute()() === 'daemon') {
    if (startNowOnly)
      throw daemonHostSendUnwired('This chat cannot start a turn right now.');
    if (!hostFeature || daemonHostChatFeatureOf(request) !== hostFeature)
      throw daemonHostSendUnwired(
        'This message cannot run on the background service yet.',
      );
    // A pairing check or another device's decision means another device
    // started it; the host send refuses that typed.
    await sendHostChatThroughDaemon(
      request,
      hostFeature,
      canCommit !== undefined || remoteSend ? 'remote' : 'local',
    );
    return;
  }
  request =
    await getChatStateService().claimRetainedTerminalAgentInputForNative(
      request,
    );
  try {
    // Before the queue row is written, so a queued turn keeps the route it was
    // sent with even if Settings change while it waits.
    const prepared = sendModelPreparer
      ? await sendModelPreparer(
          request,
          remoteSend ? (canCommit ? { canCommit } : {}) : undefined,
        )
      : request;
    // A send held for setup commits its prompt now and dispatches after this
    // returns, so refuse a known-broken dependency first, as dispatch would,
    // while the reply can still offer to reconnect it. While a setup is
    // pending this judges every send to the worktree now, including one that
    // queues behind the held turn; dispatch checks again.
    if (waitForWorktreeGitSetup(prepared.projectId, prepared.worktreeId)) {
      // A held send commits its prompt before it can start.
      if (startNowOnly) {
        const { ChatTurnBusyError } = await import('./chat-queue-service');
        throw new ChatTurnBusyError();
      }
      await assertTurnAuthDependencies({
        target: turnAuthTarget(prepared, {
          projectId: prepared.projectId,
          worktreeId: prepared.worktreeId,
          chatId: prepared.chatId,
        }),
        ...(prepared.pluginSelections
          ? { pluginSelections: prepared.pluginSelections }
          : {}),
        ...(prepared.providerType
          ? { providerType: prepared.providerType }
          : {}),
      });
      await assertBackgroundServiceReachable();
    }
    // A send into a worktree whose Git setup is still running waits in main:
    // the first becomes the held turn, shown as a sent prompt that is
    // starting, and later ones queue behind it.
    await getChatStateService().holdLocalSendForWorktreeSetup(
      prepared,
      (timestamp) =>
        buildPersistedUserMessage(prepared, prepared.userMessageId, timestamp),
      async () => {
        assertChatPairingAuthorized(canCommit);
        const { getChatQueueService } = await import('./chat-queue-service');
        persistentPromptProof(prepared)?.();
        if (canCommit) immediateSendPairingGuards.set(prepared, canCommit);
        try {
          // A queued row keeps the sender's pairing check (CAN-7877).
          await (canCommit || startNowOnly
            ? getChatQueueService().submit(prepared, 'desktop', undefined, {
                ...(canCommit ? { canCommit } : {}),
                ...(startNowOnly ? { startNowOnly } : {}),
              })
            : getChatQueueService().submit(prepared, 'desktop'));
        } finally {
          if (canCommit) immediateSendPairingGuards.delete(prepared);
        }
      },
      // A held send dispatches after this returns; its failure, or its setup
      // ending, undoes the claim there, as this catch does for one that
      // fails here.
      () =>
        getChatStateService().restoreRetainedTerminalAgentInputAfterFailedNativeAdmission(
          request,
        ),
      canCommit,
    );
  } catch (error) {
    await getChatStateService().restoreRetainedTerminalAgentInputAfterFailedNativeAdmission(
      request,
    );
    throw error;
  }
}

const STOPPED_TURN_CONTINUATION_PROMPT =
  'Continue from where you left off. Do not repeat work that is already complete.';

export async function resumeStoppedWorktreeChatTurn(
  request: ChatResumeStoppedTurnRequest,
  attemptId: string,
  options: ChatServiceOptions = {},
): Promise<void> {
  validateId(request.projectId, 'projectId');
  validateId(request.worktreeId, 'worktreeId');
  validateId(request.chatId, 'chatId');
  validateId(request.userMessageId, 'userMessageId');
  validateOptionalRepoId(request.selectedRepoId, 'selectedRepoId');
  const target = {
    projectId: request.projectId,
    worktreeId: request.worktreeId,
    chatId: request.chatId,
  };
  const queue = getChatQueueService();
  queue.confirmTurnRevived(target, request.userMessageId);
  try {
    await dispatchLocalWorktreeChatMessageNow(
      {
        ...request,
        text: STOPPED_TURN_CONTINUATION_PROMPT,
      },
      {
        ...options,
        hiddenContinuation: {
          attemptId,
        },
      },
    );
  } catch (error) {
    queue.onTurnTerminal(target, 'error', request.userMessageId);
    throw error;
  }
}

/**
 * Bot modes (CAN-10162 C4): a worktree turn a Bot started, on a harness with
 * no per-call check, runs only when every such Bot is on Autopilot. Both send
 * funnels call it before the turn is durable. A Bot chat's own turn is
 * checked where App Advisor dispatches it; with the switch off nothing is
 * read.
 */
async function assertWorktreeTurnHarnessAllowed(
  request: ChatSendMessageRequest,
  harness: () => Promise<string>,
): Promise<void> {
  if (isBotProjectId(request.projectId) || !isBotModesEnabled()) return;
  const { botModeHarnessRefusal } =
    await import('../app-advisor/bot-mode-gate');
  // Both send funnels run a chat tab's own turn: declared so (C4). The gate
  // runs `harness` only for a turn its Bots decide.
  const refusal = await botModeHarnessRefusal(request, harness, {
    chatTurn: true,
  });
  if (refusal !== null) throw new Error(refusal);
}

async function dispatchLocalWorktreeChatMessageNow(
  request: ChatSendMessageRequest,
  options: LocalChatDispatchOptions = {},
): Promise<void> {
  const turnDispatchTiming = new TurnDispatchTiming();
  // Before the chat or its prompt become durable: covers stopped-turn resume
  // and drains of queue rows written before plan chats were retired.
  assertChatScopeAcceptsTurns(request.projectId, request.worktreeId);
  // Again for a drained row: the Bot or its Primary may have changed while
  // it waited.
  await assertBotSendScope(request);
  const getWindow = options.getWindow ?? getNullWindow;
  const hiddenContinuation = options.hiddenContinuation;
  const shouldEmitUserPrompt =
    options.emitUserPrompt === true ||
    request.hiddenContext?.kind === 'canopy-watcher-event';
  if (!hiddenContinuation) {
    // Register non-persisted root-turn context before any await can expose the
    // canonical active turn to Stop. The worktree dispatch records it again at
    // its shared funnel as a defense for direct callers.
    getStoppedTurnResumeService().recordTurnContext(
      request,
      request.userMessageId,
      request.packageOverlay !== undefined,
    );
  }
  // Refuse a turn whose required dependencies are already known-unauthenticated
  // (CAN-1814 PR 5), BEFORE `ensureChatForTrustedSend` and the user-prompt
  // ingest below make it durable. This is the desktop funnel's counterpart to
  // the guard in `sendWorktreeChatMessage`; both exist because the two funnels
  // do not share a pre-persistence chokepoint.
  //
  // Cached reads only — see `lib/auth-preflight.ts` for why (CAN-399/CAN-492).
  // It runs on every drain, not only on the immediate send, so a message queued
  // behind a long turn is judged against the auth state at the moment it
  // actually dispatches rather than when it was typed.
  const authRequest = request.useLiveSessionSettings
    ? applyLiveSessionSettings(request)
    : request;
  await turnDispatchTiming.measure('auth_preflight', () =>
    assertTurnAuthDependencies({
      target: turnAuthTarget(request, {
        projectId: request.projectId,
        worktreeId: request.worktreeId,
        chatId: request.chatId,
      }),
      ...(authRequest.pluginSelections
        ? { pluginSelections: authRequest.pluginSelections }
        : {}),
      ...(authRequest.providerType
        ? { providerType: authRequest.providerType }
        : {}),
    }),
  );
  // An enforced organization gateway is judged here too, before anything is
  // durable, so the composer keeps the draft (CAN-6701). The session gate
  // re-checks after saving.
  await assertTurnModelGatewayRoute(
    request.model,
    request.providerType ??
      (request.model ? getProviderForModel(request.model) : undefined),
    () =>
      resolveAiCreditsScopeOwner({
        kind: 'work',
        projectId: request.projectId,
        worktreeId: request.worktreeId,
        chatId: request.chatId,
      }),
    'before-save',
    { deferToPolicy: true },
  );
  // CAN-6986: a turn the background service can't admit is refused before
  // its prompt is saved, so the composer can take the draft back.
  await assertBackgroundServiceReachable();
  // The queue funnel's harness check (CAN-10162 C4), from the stored tab.
  await assertWorktreeTurnHarnessAllowed(request, async () => {
    if (request.executionHarness) return request.executionHarness;
    // A chat this send creates has no tab yet (undefined). A read that
    // fails rejects, and the gate decides the turn as an unknown harness.
    const { tab } = await getChatStateService().getChatTabAndRuntime(request);
    const model = request.model ?? tab?.model;
    return (
      tab?.executionHarness ??
      (model ? getExecutionHarnessForModel(model) : undefined) ??
      request.providerType ??
      tab?.providerType ??
      'claude'
    );
  });
  const directLocalUserSend =
    !hiddenContinuation &&
    !shouldEmitUserPrompt &&
    !request.remoteInput &&
    request.initiationSource === 'user' &&
    !request.turnOverride &&
    options.creditRetryAttemptId === undefined;
  if (
    directLocalUserSend &&
    request.providerType === 'ollama' &&
    isOllamaModel(request.model)
  ) {
    const { getOllamaService, OllamaServerUnavailableError } =
      await import('../ollama/service');
    try {
      await getOllamaService().ensureServerRunning('chat');
    } catch (error) {
      if (!(error instanceof OllamaServerUnavailableError)) throw error;
      if (
        !(await getChatStateService().hasTranscriptMessage(
          request,
          request.chatId,
          request.userMessageId,
        ))
      ) {
        throw new OllamaRefusedBeforeSaveError(error.message);
      }
    }
  }
  if (request.watcherFired && request.watcherDeliveryId)
    await assertWatcherDeliveryIngress(request);
  const canCommit =
    options.canCommit ?? options.queueDispatch?.authorization?.canDispatch;
  const beforeCommit =
    options.beforeCommit ?? options.queueDispatch?.authorization?.beforeCommit;
  assertChatPairingAuthorized(canCommit);
  beforeCommit?.();
  await getChatStateService().ensureChatForTrustedSend(
    request,
    canCommit,
    undefined,
    beforeCommit,
  );
  persistentPromptProof(request)?.(request);
  // A guarded send writes its prompt only with `:accepted` (one transaction),
  // so a revoked send leaves nothing and `:accepted` never lacks its prompt.
  let stagedUserPrompt: Record<string, unknown> | undefined;
  let announceStagedPrompt: (() => void) | undefined;
  let turnHandoffAccepted = false;
  if (!hiddenContinuation) {
    const persistedUserMessage = buildPersistedUserMessage(
      request,
      request.userMessageId,
      Date.now(),
    );
    const userPromptEvent = {
      type: 'canopy_user_prompt',
      original_text: request.text,
      canopy_turn_user_message_id: request.userMessageId,
      ...(request.resumesInterruptedTurn
        ? { canopy_resumes_interrupted_turn: true }
        : {}),
      provider:
        request.providerType ??
        (request.model ? getProviderForModel(request.model) : undefined),
      // The durable queue already retains this identity. The prompt reducer
      // recovers structured answers from the retained answered question.
      ...(request.asyncQuestionId
        ? { canopy_async_question_id: request.asyncQuestionId }
        : {}),
      ...(request.autoResume?.resumesUserMessageId
        ? {
            canopy_resumes_user_message_id:
              request.autoResume.resumesUserMessageId,
          }
        : {}),
      canopy_persisted_messages: [persistedUserMessage],
    };
    // Only queue-drained dispatches announce the user prompt: for immediate
    // sends the renderer already appended the message locally, and the Codex
    // transcript reducer appends canopy_user_prompt without dedupe.
    const announceUserPrompt = (): void => {
      sendToWindow(getWindow(), IPC_CHANNELS.chatEvent, {
        projectId: request.projectId,
        worktreeId: request.worktreeId,
        chatId: request.chatId,
        data: userPromptEvent,
      });
    };
    if (canCommit) {
      if (options.creditRetryAttemptId === undefined) {
        const accepted = await getChatStateService().hasMutation(
          { projectId: request.projectId, worktreeId: request.worktreeId },
          `${request.chatId}:${request.userMessageId}:accepted`,
        );
        if (accepted) {
          // An earlier build could accept a guarded send without its prompt.
          await getChatStateService().repairAcceptedUserPrompt(
            request,
            userPromptEvent,
            canCommit,
          );
          getChatQueueService().onTurnTerminal(
            request,
            'complete',
            request.userMessageId,
          );
          return;
        }
      }
      stagedUserPrompt = userPromptEvent;
      if (shouldEmitUserPrompt) announceStagedPrompt = announceUserPrompt;
    } else {
      const verifyPrompt = persistentPromptProof(request);
      const committed = await turnDispatchTiming.measure('prompt_commit', () =>
        getChatStateService().ingestProviderEvent({
          projectId: request.projectId,
          worktreeId: request.worktreeId,
          chatId: request.chatId,
          mutationId: `${request.chatId}:${request.userMessageId}:user-prompt`,
          data: userPromptEvent,
          beforePublish:
            verifyPrompt || beforeCommit
              ? (): void => {
                  beforeCommit?.();
                  verifyPrompt?.();
                }
              : undefined,
          ...(request.providerType
            ? { providerType: request.providerType }
            : {}),
          turnUserMessageId: request.userMessageId,
        }),
      );
      if (!committed) {
        const accepted = await getChatStateService().hasMutation(
          { projectId: request.projectId, worktreeId: request.worktreeId },
          `${request.chatId}:${request.userMessageId}:accepted`,
        );
        // A funded queue Retry deliberately reuses the refused prompt's identity.
        // Its prior acceptance records handoff, not successful provider execution.
        if (accepted && options.creditRetryAttemptId === undefined) {
          getChatQueueService().onTurnTerminal(
            request,
            'complete',
            request.userMessageId,
          );
          return;
        }
      }
      if (committed && shouldEmitUserPrompt) announceUserPrompt();
    }
  }
  const { dispatchWorktreeChatTurn: dispatchTurn } =
    await import('../lib/worktree-chat-turn');
  const dispatchWorktreeChatTurn = (
    turn: DispatchWorktreeChatTurnOptions<ProviderEventIngestResult>,
  ): Promise<void> =>
    request.agentSenderProvenance
      ? withAgentSenderAuthority(
          request,
          () => dispatchTurn(turn),
          revalidateAgentSenderRequest,
        )
      : dispatchTurn(turn);
  let sessionDisposedAtAcceptance = false;
  // A failed acceptance wrote nothing, so the next provider event retries it;
  // the chat-start claim and the Run now receipt ride on it.
  const commitAcceptanceOnce = retryableAcceptance(async () => {
    const facts: AcceptanceFacts = {
      ...(stagedUserPrompt ? { stagedPrompt: stagedUserPrompt } : {}),
      // A prompt sent into a disposed session never runs, so it leaves
      // the chat's one-time start pending for the next accepted send.
      ...(request.startsNewTrackedChat
        ? { claimsChatStart: sessionDisposedAtAcceptance ? 'defer' : true }
        : {}),
      ...(options.acceptanceReceipt
        ? { commandResult: options.acceptanceReceipt }
        : {}),
    };
    if (stagedUserPrompt)
      await getChatStateService().commitAutomationStartBanner(request);
    const { data, applied } = await commitAcceptedUserPrompt(
      request,
      request.pendingSystemInstructions?.map(({ id }) => id),
      facts,
    ).catch(async (error: unknown) => {
      // The send was handed off even though its acceptance write
      // failed, so its Run now receipt still has to be durable.
      if (facts.commandResult)
        await getChatStateService()
          .recordCommandReceipt(request, facts.commandResult)
          .catch(() => undefined);
      throw error;
    });
    // A deduplicated `:accepted` (a funded credit retry) wrote no
    // prompt, and the renderer already shows the first one.
    if (applied) announceStagedPrompt?.();
    if (shouldEmitUserPrompt) sendAcceptedUserPrompt(getWindow, request, data);
  });
  const constituentAcceptances = Array.from(
    new Set(request.consolidatedWatcherUserMessageIds ?? []),
  )
    .filter((userMessageId) => userMessageId !== request.userMessageId)
    .map((userMessageId) =>
      retryableAcceptance(async () => {
        await commitAcceptedUserPrompt({ ...request, userMessageId });
      }),
    );
  // A failed constituent write must not skip this send's own acceptance, which
  // carries its Run now receipt.
  const commitConstituentAcceptances = async (): Promise<void> => {
    for (const commit of constituentAcceptances)
      await commit().catch((error: unknown) => {
        logMainProcessWarn(
          '[chat-service] Failed to commit an accepted consolidated watcher prompt',
          error,
        );
      });
  };
  const acceptanceTasks: Promise<void>[] = [];
  try {
    await dispatchWorktreeChatTurn({
      ...request,
      ...(options.queueDispatch?.authorization
        ? { authorization: options.queueDispatch.authorization }
        : {}),
      ...(canCommit ? { canCommit } : {}),
      requiredAccountProxyConnectionId:
        options.requiredAccountProxyConnectionId,
      countsTowardSkillUsage:
        !hiddenContinuation &&
        !request.hiddenContext &&
        (request.initiationSource === 'user' ||
          request.initiationSource === 'portal'),
      ...(options.executionContext === undefined
        ? {}
        : { executionContext: options.executionContext }),
      planMode: request.planMode ?? false,
      initiationSource: resolvePresentationSource(request, 'user'),
      getWindow,
      turnDispatchTiming,
      providerEventSequenceNamespace:
        hiddenContinuation?.attemptId ?? options.creditRetryAttemptId,
      ...(hiddenContinuation
        ? {
            hiddenDeferredContinuation: true,
            hiddenContinuationKind: 'stopped_turn_resume' as const,
          }
        : {
            // A typed send may steer this turn when its settings match
            // (CAN-10287); a hidden continuation records no request.
            typedSteerRequest: request,
            onTurnAccepted: (accepted): void => {
              turnHandoffAccepted = true;
              sessionDisposedAtAcceptance = accepted?.sessionDisposed === true;
              options.onTurnAccepted?.();
              const task = (async (): Promise<void> => {
                await commitConstituentAcceptances();
                await commitAcceptanceOnce();
              })().catch((error: unknown) => {
                logMainProcessWarn(
                  '[chat-service] Failed to commit accepted local turn',
                  error,
                );
              });
              acceptanceTasks.push(task);
            },
          }),
      onBeforeChatEvent: async (event) => {
        // A failed acceptance wrote nothing: retry it, with a guarded send's
        // prompt, before this event's output.
        if (turnHandoffAccepted) {
          await commitConstituentAcceptances();
          await commitAcceptanceOnce().catch((error: unknown) => {
            logMainProcessWarn(
              '[chat-service] Failed to commit local acceptance before provider event',
              error,
            );
          });
        }
        // The provider that ran wins: lane selection may substitute one.
        const providerType = event.providerType ?? request.providerType;
        const outcome =
          await getChatStateService().ingestProviderEventWithResult({
            projectId: event.projectId,
            worktreeId: event.worktreeId,
            chatId: event.chatId,
            data: event.data,
            mutationId: `${request.chatId}:${request.userMessageId}:provider:${event.sequenceNamespace}:${event.sequence}`,
            ...(providerType ? { providerType } : {}),
            ...(event.turnUserMessageId
              ? { turnUserMessageId: event.turnUserMessageId }
              : {}),
            ...(event.onCommitQueued
              ? { onCommitQueued: event.onCommitQueued }
              : {}),
          });
        return normalizeProviderEventIngestResult(outcome);
      },
    });
  } catch (error) {
    if (request.managedDelegationDeliveryId) {
      await getChatStateService().removeUnacceptedUserPrompt({
        projectId: request.projectId,
        worktreeId: request.worktreeId,
        chatId: request.chatId,
        userMessageId: request.userMessageId,
      });
    }
    throw error;
  }
  await Promise.all(acceptanceTasks);
}

/**
 * A person's send, not an automatic one: the transient-retry service's own
 * dispatch, watchers, agent sends and managed delegation deliveries never
 * cancel a pending automatic retry.
 */
function isUserInitiatedImmediateSend(
  request: ChatSendMessageRequest,
): boolean {
  return (
    request.initiationSource !== 'automation' &&
    request.watcherFired === undefined &&
    request.agentSent === undefined &&
    !request.managedDelegationDeliveryId
  );
}

// Live caller surfaces belong to this request, not the serializable queue
// payload. Restored/edited rows use the application's registered surfaces.
// Billing constraints are persisted separately on the main-owned queue row.
const remoteControlQueueOptions = new WeakMap<
  ChatSendMessageRequest,
  ChatServiceOptions
>();
const immediateSendPairingGuards = new WeakMap<
  ChatSendMessageRequest,
  ChatPairingCheck
>();

export async function dispatchHostQueuedWorktreeChatMessage(
  request: ChatSendMessageRequest,
  origin: 'desktop' | 'portal',
  fromQueue: boolean,
  authorization?: AuthorizedChatDispatch,
  queueOptions: ChatQueueDispatchOptions = {},
): Promise<void> {
  // CAN-9908: main's queue never runs under the daemon chat route
  // (`isMainChatQueueAdmitted`); the daemon drains its own queue. Nothing
  // dequeued here may dispatch a turn in main.
  if (resolveChatMessagingRoute()() === 'daemon')
    throw canopyCapabilityUnavailableError(
      'Queued chat messages run on the background service.',
    );
  let turnAccepted = false;
  // A `chat:command` send dispatched now reaches its dispatcher with
  // `queueDispatch` set, which skips the entry-point `'manual-send'` cancel.
  // Cancel a pending automatic retry once this send is accepted, so a refused
  // send leaves the retry in place and an accepted one never runs beside a
  // second turn. Queued sends cancel when they leave the queue.
  let automaticRetryPending =
    !fromQueue && isUserInitiatedImmediateSend(request);
  const cancelAutomaticRetry = (): void => {
    if (!automaticRetryPending) return;
    automaticRetryPending = false;
    cancelTransientRetryForChat(
      {
        projectId: request.projectId,
        worktreeId: request.worktreeId,
        chatId: request.chatId,
      },
      'manual-send',
    );
  };
  const onTurnAccepted = (): void => {
    turnAccepted = true;
    queueOptions.reportHandoff?.(true);
    cancelAutomaticRetry();
  };
  const state = getChatStateService();
  await state.runWithScopeActivity(
    { projectId: request.projectId, worktreeId: request.worktreeId },
    async () => {
      try {
        await dispatchHostQueuedWorktreeChatMessageNow(
          request,
          origin,
          fromQueue,
          onTurnAccepted,
          authorization,
          queueOptions,
        );
        // Dispatchers that don't report acceptance (the `portal` origin)
        // resolve only once the send was admitted.
        cancelAutomaticRetry();
      } catch (error) {
        // A held send remains queue-owned user intent. In particular, do not
        // settle an independent-branch startup as rejected: no prompt was
        // committed and the queue will retry after native work ends.
        if (error instanceof TurnHeldForBackgroundWorkError) throw error;
        // Setup-queued split starts outlive the tool executor. Confirm the
        // one-shot marker with main-owned state, never a stale renderer copy.
        let pendingStartup = false;
        if (
          origin === 'desktop' &&
          !turnAccepted &&
          request.pendingSystemInstructions?.some(
            (instruction) => instruction.id === 'independent-agent-start',
          )
        ) {
          try {
            const tabs = await state.getCompatibilityTabs(request, {
              chatIds: [request.chatId],
            });
            const tab = tabs.tabs.find(
              (candidate) => candidate.id === request.chatId,
            );
            pendingStartup =
              Boolean(
                tab?.forkedFrom &&
                tab.forkedFrom.worktreeId !== request.worktreeId &&
                tab.pendingSystemInstructions?.some(
                  (instruction) => instruction.id === 'independent-agent-start',
                ),
              ) &&
              !(await state.hasMutation(
                request,
                `${request.chatId}:${request.userMessageId}:accepted`,
              ));
          } catch (readError) {
            logMainProcessWarn(
              '[split-agent] Failed to inspect rejected startup',
              readError,
            );
          }
        }
        if (pendingStartup)
          await closeRejectedSplitAgentStartup(request, error, state);
        throw error;
      }
    },
  );
}

/**
 * A root agent's queued message to a project chat, or an agent-originated
 * pipeline run's, runs with that chat's current approval settings, never the
 * copy captured when it was queued. A root agent's message is re-admitted
 * against them at dispatch; an agent-originated run's runs with them, with no
 * approval override. They are also its admitted approval, so the turn never
 * runs with authority gained after this read.
 */
async function withCurrentTargetApprovalSettings(
  request: ChatSendMessageRequest,
): Promise<ChatSendMessageRequest> {
  const provenance = request.agentSenderProvenance;
  if (!provenance || isBotProjectId(request.projectId)) return request;
  // A pipeline run a user started keeps the approval override it was
  // admitted with (D2); one an agent wrote or started runs with the target
  // chat's current approvals, and can't override them (D11).
  const agentOriginated =
    provenance.sender.kind === 'project' ||
    ('agentOrigin' in provenance && provenance.agentOrigin !== undefined);
  if (!agentOriginated) return request;
  if (request.turnOverride?.approvalMode !== undefined)
    throw new AgentSenderContextError(
      'authorization_conflict',
      'An agent-originated message cannot change the target chat’s approvals.',
    );
  const { selectedRepoId: _carriedRepo, ...rest } = request;
  void _carriedRepo;
  const policy = await resolveWorktreeChatApprovalPolicy(request);
  return {
    ...rest,
    approvalMode: policy.mode,
    sessionApprovalRules: policy.sessionRules,
    admittedApproval: {
      approvalMode: policy.mode,
      sessionApprovalRules: policy.sessionRules,
    },
    ...(policy.selectedRepoId ? { selectedRepoId: policy.selectedRepoId } : {}),
  };
}

/**
 * Revalidates a queued send's sender and, for a project agent's send, reads
 * the target's current approval settings and admits them again. Those settings
 * become the turn's admitted limit only if nothing approval-related changed
 * between the read and the admission; otherwise both run again, up to three
 * times, then the send is refused.
 */
async function withReadmittedQueuedSendApproval(
  request: ChatSendMessageRequest,
): Promise<ChatSendMessageRequest> {
  const hasAgentMetadata =
    request.agentSent !== undefined ||
    request.agentSenderProvenance !== undefined ||
    request.hiddenContext?.kind === 'agent-sender-context';
  const target = {
    projectId: request.projectId,
    worktreeId: request.worktreeId,
    chatId: request.chatId,
  };
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const chatRevision = getChatApprovalStateRevision(target);
    const settingsRevision = getApprovalSettingsRevision();
    const readmitted = await withCurrentTargetApprovalSettings(request);
    if (hasAgentMetadata) await revalidateAgentSenderRequest(readmitted);
    if (
      readmitted === request ||
      (getChatApprovalStateRevision(target) === chatRevision &&
        getApprovalSettingsRevision() === settingsRevision)
    )
      return readmitted;
  }
  throw new AgentSenderContextError(
    'authorization_conflict',
    "The target chat's tool approvals kept changing while this message was checked.",
  );
}

/**
 * An automation's own send (CAN-4549) records its bound context on the target
 * tab before the turn, as its native path did, from the admitted request so a
 * queued row restored after a restart keeps its lineage.
 */
async function applyAutomationExecutionContext(
  request: ChatSendMessageRequest,
): Promise<string | undefined> {
  const executionContext = request.automationDispatch?.executionContext;
  if (executionContext === undefined) return undefined;
  await getChatStateService().updateCompatibilityTab(
    { projectId: request.projectId, worktreeId: request.worktreeId },
    request.chatId,
    (tab) =>
      tab.executionContext === executionContext
        ? null
        : { ...tab, executionContext },
    undefined,
    { metadataOnly: true },
  );
  return executionContext;
}

async function dispatchHostQueuedWorktreeChatMessageNow(
  request: ChatSendMessageRequest,
  origin: 'desktop' | 'portal',
  fromQueue: boolean,
  onTurnAccepted: () => void,
  authorization: AuthorizedChatDispatch | undefined,
  queueOptions: ChatQueueDispatchOptions,
): Promise<void> {
  if (
    request.managedDelegationDeliveryId &&
    (request.managedDelegationDeliveryId !== request.userMessageId ||
      !isDelegationDeliveryActive(request, request.managedDelegationDeliveryId))
  ) {
    queueOptions.reportHandoff?.(false);
    getChatQueueService().onTurnTerminal(
      request,
      'cancelled',
      request.userMessageId,
    );
    return;
  }
  const getWindow = getWorktreeChatWindow;
  const remoteControlOptions = remoteControlQueueOptions.get(
    queueOptions.callerRequest ?? request,
  );
  const canCommit =
    authorization?.canDispatch ??
    (!fromQueue
      ? (immediateSendPairingGuards.get(request) ??
        remoteControlOptions?.canCommit)
      : undefined);
  const beforeCommit =
    queueOptions.beforeCommit ??
    authorization?.beforeCommit ??
    (!fromQueue ? remoteControlOptions?.beforeCommit : undefined);
  assertChatPairingAuthorized(canCommit);
  beforeCommit?.();
  if (fromQueue) {
    const cancelledAutomaticRetry = cancelTransientRetryForChat(
      request,
      'queued-manual-send',
    );
    if (cancelledAutomaticRetry) {
      queueOptions.reportHandoff?.(false);
      getChatQueueService().onTurnTerminal(
        request,
        'cancelled',
        request.userMessageId,
      );
      return;
    }
  }
  // CAN-10446: a person's turn that would take its harness from the
  // assignments waits, bounded, for main's first read. The queue already owns
  // this send (its gate, reservation and Stop preparation), so later sends
  // and the chat's retries queue behind it and a chat Stop ends it.
  if (
    isUserInitiatedImmediateSend(request) &&
    isModelHarnessAssignmentsReadJoinable()
  ) {
    const { beginChatAutoRouting } = await import('../lib/chat-turn-stop');
    const routing = beginChatAutoRouting(request);
    let waited: Awaited<ReturnType<typeof awaitAssignmentsForUnpinnedTurn>>;
    try {
      waited = await awaitAssignmentsForUnpinnedTurn(
        request,
        async () =>
          (
            await readChatTabsFile(request.projectId, request.worktreeId).catch(
              () => undefined,
            )
          )?.tabs.find((tab) => tab.id === request.chatId),
        routing.controller.signal,
        () => queueOptions.isStopped?.() === true,
      );
    } finally {
      routing.dispose();
    }
    if (waited) {
      // Stopped before it was typed: the queue settles it as stopped.
      if (queueOptions.isStopped?.())
        throw new AutoModelRoutingInProgressError();
      assertChatPairingAuthorized(canCommit);
      // A restored row's echo can predate the read, as a composer send's
      // can. Auto routing reads its echo and judges it after routing.
      if (request.modelSelectionMode !== 'auto')
        request = withoutUnpinnedHarnessEcho(request, waited.tab);
    }
  }
  request = await withReadmittedQueuedSendApproval(request);
  const verifyQueued = persistentPromptProof(
    request,
    queueOptions.callerRequest,
  );
  if (verifyQueued && fromQueue) {
    await refreshPersistentPromptEvidence();
    assertChatPairingAuthorized(canCommit);
  }
  verifyQueued?.(request);
  // Every send pins its Agent before it is queued. One that still names a bare
  // Agent on the default model was switched to it while queued; running it
  // would re-read Settings, so it is refused before the turn starts.
  if (
    request.modelSelectionMode !== 'auto' &&
    request.model !== undefined &&
    isInheritingAgentModel(request.model)
  ) {
    throw new Error(
      `${getModelDisplayName(request.model)} now uses the default model. Choose it again, then send.`,
    );
  }
  const automationExecutionContext =
    await applyAutomationExecutionContext(request);
  // A Run now on the live session's settings never keeps a plugin the chat
  // has since removed: then it runs on its own settings (CAN-8630).
  if (
    request.useLiveSessionSettings === true &&
    !isGeneratedInputRequest(request) &&
    !livePluginsWithin(request)
  ) {
    request = { ...request };
    delete request.useLiveSessionSettings;
  }
  // Generated input keeps the live session's settings only while its
  // committed selection still allows them. Otherwise it runs on that
  // selection, held while background work runs, so it may restart an idle
  // session (CAN-8768). The chat's selection is committed for it, except for
  // an automation's own authorized one or an explicit turn override.
  const ownSelection =
    classifyInputRequest(request) === 'automation' ||
    request.turnOverride?.pluginSelections !== undefined;
  let generatedOnCommitted = false;
  if (isGeneratedInputRequest(request)) {
    const live =
      getSessionTurnSettings(
        request.projectId,
        request.worktreeId,
        request.chatId,
      ) !== undefined;
    let committed: Awaited<ReturnType<typeof readCommittedPluginSelections>> =
      ownSelection ? {} : undefined;
    try {
      committed ??= await readCommittedPluginSelections(request);
    } catch (error) {
      // Stopped meanwhile: settle as stopped, never kept to retry.
      if (queueOptions.isStopped?.())
        throw new AutoModelRoutingInProgressError();
      // Served by the daemon (CAN-10147): refused as is, so the queue parks
      // the row instead of retrying it.
      if (error instanceof TaskChatSettingsUnservedError) throw error;
      // Nothing was sent: the queue keeps the row (an immediate send as a
      // held one) and drains it again.
      if (!fromQueue) throw new TurnHeldForBackgroundWorkError();
      throw new AutoModelRoutingInProgressError(undefined, error);
    }
    // A Stop during that read: the queue settles the send as stopped.
    if (queueOptions.isStopped?.()) throw new AutoModelRoutingInProgressError();
    if (committed) {
      // Kept on the live session, a fallback to the request's own settings
      // still never revives what the committed selection removed.
      request = { ...request, ...committed };
      if (live ? !liveSettingsWithin(request) : !ownSelection) {
        delete request.useLiveSessionSettings;
        generatedOnCommitted = true;
      }
    }
  }
  // Explicit Run now and generated deliveries use captured live settings.
  // Ordinary input keeps live-applicable choices; only a refused send may
  // fall back below, after routing and session reuse have been checked.
  let usesLiveSessionSettings =
    (request.useLiveSessionSettings === true ||
      (isGeneratedInputRequest(request) && !generatedOnCommitted)) &&
    getSessionTurnSettings(
      request.projectId,
      request.worktreeId,
      request.chatId,
    ) !== undefined;
  const routes =
    !usesLiveSessionSettings &&
    request.modelSelectionMode === 'auto' &&
    autoModelRoutingDispatcher !== undefined;
  let dispatchRequest: ChatSendMessageRequest = usesLiveSessionSettings
    ? { ...request, useLiveSessionSettings: true }
    : routes && autoModelRoutingDispatcher
      ? await autoModelRoutingDispatcher(request, origin, fromQueue, {
          canCommit,
          isStopped: queueOptions.isStopped,
        }).catch((error: unknown) => {
          // A Stop that aborted routing settles as stopped, not failed.
          if (queueOptions.isStopped?.())
            throw new AutoModelRoutingInProgressError();
          // Routing asks to retry later: generated input sent at once is
          // kept as a held row, not lost (CAN-8768).
          if (
            !fromQueue &&
            generatedOnCommitted &&
            isAutoModelRoutingInProgressError(error)
          )
            throw new TurnHeldForBackgroundWorkError();
          throw error;
        })
      : request;
  // Routing awaits: a plugin the chat removed meanwhile is neither sent nor
  // written back to the tab (CAN-8630), for generated input sent at once too.
  const followsChatSelection = generatedOnCommitted && !ownSelection;
  if (
    routes &&
    (fromQueue || followsChatSelection) &&
    (!isGeneratedInputRequest(request) || followsChatSelection) &&
    request.turnOverride?.pluginSelections === undefined
  ) {
    let committed: Awaited<ReturnType<typeof readCommittedPluginSelections>>;
    try {
      committed = await readCommittedPluginSelections(dispatchRequest);
    } catch (error) {
      // Stopped meanwhile: settle as stopped, never kept to retry.
      if (queueOptions.isStopped?.())
        throw new AutoModelRoutingInProgressError();
      if (error instanceof TaskChatSettingsUnservedError) throw error;
      // Nothing was sent: the queue puts the row back (an immediate send as a
      // held one) and drains it again.
      if (!fromQueue) throw new TurnHeldForBackgroundWorkError();
      throw new AutoModelRoutingInProgressError(undefined, error);
    }
    // A Stop during that read: the queue settles the send as stopped.
    if (queueOptions.isStopped?.()) throw new AutoModelRoutingInProgressError();
    if (committed) {
      dispatchRequest = { ...dispatchRequest, ...committed };
      getChatQueueService().notePluginSelectionsSent(
        dispatchRequest,
        dispatchRequest.userMessageId,
        dispatchRequest.pluginSelections,
        dispatchRequest.deferredToolsAllowed,
      );
    }
  }
  // Only a Claude chat can be terminal-backed: one saved in terminal mode, or
  // an Execute main marked at admission, since its chat may have switched
  // since. Other sends skip the read. Tab metadata is enough here, so no
  // transcript is loaded.
  const liveTab =
    (dispatchRequest.providerType ??
      (dispatchRequest.model
        ? getProviderForModel(dispatchRequest.model)
        : 'claude')) === 'claude' &&
    (dispatchRequest.queuedPlanImplementation === true ||
      isTerminalBackedInterfaceMode(
        getEffectiveClaudeChatInterfaceMode(dispatchRequest.interfaceMode),
      ))
      ? (
          await readChatTabsFile(
            dispatchRequest.projectId,
            dispatchRequest.worktreeId,
          )
        ).tabs.find((tab) => tab.id === dispatchRequest.chatId)
      : undefined;
  // A plan implementation goes by the live chat's mode, whichever way it
  // switched after the Execute was queued: one saved while the chat was
  // native takes the terminal path, and its refusal, once the chat is
  // terminal-backed (CAN-8826).
  const planImplementation =
    liveTab?.trackedPlanImplementation?.userMessageId ===
      dispatchRequest.userMessageId &&
    !liveTab.trackedPlanImplementation.outcome;
  if (planImplementation)
    dispatchRequest = {
      ...dispatchRequest,
      interfaceMode: liveTab?.interfaceMode,
    };
  const terminalPlanImplementation =
    planImplementation &&
    isTerminalBackedInterfaceMode(
      getEffectiveClaudeChatInterfaceMode(dispatchRequest.interfaceMode),
    );
  let liveTerminal = true;
  if (
    (dispatchRequest.agentSent || terminalPlanImplementation) &&
    isTerminalBackedInterfaceMode(
      getEffectiveClaudeChatInterfaceMode(dispatchRequest.interfaceMode),
    )
  ) {
    // The tab may have left terminal mode after this input was queued. Deliver
    // through the live mode, or the terminal send re-enqueues it forever.
    // This is the same check delivery makes, so a terminal-mode chat on a
    // gateway model goes native here instead of retrying forever there.
    const liveTab = (
      await readChatTabsFile(
        dispatchRequest.projectId,
        dispatchRequest.worktreeId,
      )
    ).tabs.find((tab) => tab.id === dispatchRequest.chatId);
    liveTerminal = !liveTab || isTerminalBackedClaudeTab(liveTab);
    if (
      !isTerminalBackedInterfaceMode(
        getEffectiveClaudeChatInterfaceMode(liveTab?.interfaceMode),
      )
    )
      dispatchRequest = {
        ...dispatchRequest,
        interfaceMode: liveTab?.interfaceMode,
      };
  }
  if (
    liveTerminal &&
    (dispatchRequest.agentSent || terminalPlanImplementation) &&
    isTerminalBackedInterfaceMode(
      getEffectiveClaudeChatInterfaceMode(dispatchRequest.interfaceMode),
    )
  ) {
    assertChatPairingAuthorized(canCommit);
    beforeCommit?.();
    // A Stop since the queue took this row: settle it as stopped, untyped.
    if (queueOptions.isStopped?.()) throw new AutoModelRoutingInProgressError();
    await sendWorktreeChatMessage(dispatchRequest, {
      getWindow,
      preserveActiveTab: true,
      appAdvisorSurfaces: queuedAppAdvisorSurfaces,
      ...(canCommit ? { canCommit } : {}),
      ...(beforeCommit ? { beforeCommit } : {}),
      // Only a queued send has a row to drain again; an immediate one that
      // finds the chat no longer terminal is delivered natively below it.
      ...(fromQueue ? { expectTerminalDelivery: true as const } : {}),
      ...(queueOptions.isStopped ? { isStopped: queueOptions.isStopped } : {}),
      onTurnAccepted,
    });
    queueOptions.reportHandoff?.(true);
    try {
      await recordDeliveredSendReceipt(
        dispatchRequest,
        queueOptions.acceptanceReceipt,
      );
    } finally {
      // The terminal session gates its own turns and never reports them to
      // the host queue, so release this turn now or later sends never drain.
      getChatQueueService().onTurnTerminal(
        dispatchRequest,
        'complete',
        dispatchRequest.userMessageId,
      );
    }
    return;
  }

  const specialNativeTarget =
    origin === 'desktop' &&
    (isCoworkWorkspace(dispatchRequest.projectId) ||
      isBotProjectId(dispatchRequest.projectId) ||
      dispatchRequest.projectId === PIPELINE_EDITOR_PROJECT_ID);
  if (
    !specialNativeTarget &&
    (usesLiveSessionSettings ||
      generatedOnCommitted ||
      !isGeneratedInputRequest(dispatchRequest))
  ) {
    const target = {
      projectId: dispatchRequest.projectId,
      worktreeId: dispatchRequest.worktreeId,
      chatId: dispatchRequest.chatId,
    };
    if (
      chatHasNativeBackgroundWork(
        target.projectId,
        target.worktreeId,
        target.chatId,
      )
    ) {
      let decision:
        | Awaited<ReturnType<typeof decideTurnSessionReuse>>
        | undefined;
      let fellBackToLiveSettings = false;
      try {
        // A live-settings send can still need a restart (an account, owner
        // or routing change); recreate markers wait for a later turn.
        decision = usesLiveSessionSettings
          ? await decideTurnSessionReuse(
              applyLiveSessionSettings(dispatchRequest),
              { deferRecreateMarkers: true },
            )
          : await decideTurnSessionReuse(dispatchRequest);
        // Only a refused ordinary send needs a fallback. Never replace a
        // requested Plan/proposal restriction with broader live permissions.
        // Nor fall back to live settings the committed selection revoked.
        if (
          !usesLiveSessionSettings &&
          !generatedOnCommitted &&
          holdsForBackgroundWork(target, decision) &&
          liveSettingsKeepRestrictions(dispatchRequest)
        ) {
          dispatchRequest = {
            ...dispatchRequest,
            useLiveSessionSettings: true,
          };
          usesLiveSessionSettings = true;
          fellBackToLiveSettings = true;
          decision = await decideTurnSessionReuse(
            applyLiveSessionSettings(dispatchRequest),
            { deferRecreateMarkers: true },
          );
        }
      } catch (error) {
        logMainProcessWarn(
          '[chat] Session reuse decision failed before dispatch:',
          error,
        );
      }
      // Stopped during the reuse check: settle as stopped, whatever it decided.
      if (queueOptions.isStopped?.())
        throw new AutoModelRoutingInProgressError();
      // Generated input on the committed selection fails closed: a reuse
      // check that failed still holds it while background work runs.
      if (
        decision !== undefined
          ? holdsForBackgroundWork(target, decision)
          : generatedOnCommitted
      ) {
        assertChatPairingAuthorized(canCommit);
        throw new TurnHeldForBackgroundWorkError();
      }
      // The fallback still sends on the model the person chose, so its
      // reply neither runs on nor reports the live model over their choice.
      if (fellBackToLiveSettings) {
        assertChatPairingAuthorized(canCommit);
        await applyRequestModelToLiveSession(dispatchRequest);
      }
    }
  }
  // A special native dispatcher commits the prompt before it acquires a
  // session, so a send that would recycle one with background work waits
  // here, before anything is saved, as a worktree send does above (CAN-8966).
  if (
    specialNativeTarget &&
    (await specialNativeSendHoldsForBackgroundWork(dispatchRequest))
  ) {
    if (queueOptions.isStopped?.()) throw new AutoModelRoutingInProgressError();
    assertChatPairingAuthorized(canCommit);
    throw new TurnHeldForBackgroundWorkError();
  }
  // On the live session's settings, queued or immediate, the turn has the
  // live plugins and deferred tools (CAN-8630, CAN-8830); a special native
  // dispatcher starts it with the request's own.
  if (usesLiveSessionSettings && !specialNativeTarget) {
    const live = applyLiveSessionSettings(dispatchRequest);
    getChatQueueService().notePluginSelectionsSent(
      dispatchRequest,
      dispatchRequest.userMessageId,
      // A session that exits before handoff falls back to the request's own
      // plugins, so when the two differ (connectors or MCP auth handlers) the
      // turn's are unknown and nothing steers in, until CAN-8819 records what
      // the dispatch resolves (CAN-8830).
      pluginSelectionsEqual(
        normalizePluginSelections(live.pluginSelections),
        normalizePluginSelections(dispatchRequest.pluginSelections),
      )
        ? live.pluginSelections
        : null,
      // Off only when the live session and the request both have them off:
      // a session that exits before handoff falls back to the request's own.
      live.deferredToolsAllowed === false &&
        dispatchRequest.deferredToolsAllowed === false
        ? false
        : undefined,
    );
  } else if (generatedOnCommitted)
    getChatQueueService().notePluginSelectionsSent(
      dispatchRequest,
      dispatchRequest.userMessageId,
      dispatchRequest.pluginSelections,
      dispatchRequest.deferredToolsAllowed,
    );

  if (specialNativeTarget) {
    assertChatPairingAuthorized(canCommit);
    beforeCommit?.();
    if (!specialNativeChatDispatcher)
      throw new Error('Native chat dispatch is unavailable');
    await withAgentSenderAuthority(
      dispatchRequest,
      () =>
        specialNativeChatDispatcher?.(
          dispatchRequest,
          authorization,
          canCommit,
          // Reported at the hand-off, so a later failure is never "not sent".
          onTurnAccepted,
        ),
      revalidateAgentSenderRequest,
    );
    queueOptions.reportHandoff?.(true);
    await recordDeliveredSendReceipt(
      dispatchRequest,
      queueOptions.acceptanceReceipt,
    );
    return;
  }
  assertChatPairingAuthorized(canCommit);
  beforeCommit?.();
  // A pipeline override's model holds over a change made while it was queued.
  await getChatStateService().commitTurnOverrideModelFor(
    dispatchRequest,
    canCommit,
    beforeCommit,
  );
  // The queue admitted this send: its dispatchers must not submit it again.
  const queueDispatch = {
    ...(authorization ? { authorization } : {}),
    ...(fromQueue ? { dequeued: true as const } : {}),
  };
  if (origin === 'desktop') {
    await dispatchLocalWorktreeChatMessageNow(dispatchRequest, {
      getWindow,
      onTurnAccepted,
      queueDispatch,
      ...(canCommit ? { canCommit } : {}),
      ...(beforeCommit ? { beforeCommit } : {}),
      ...(automationExecutionContext !== undefined
        ? { executionContext: automationExecutionContext }
        : {}),
      creditRetryAttemptId: queueOptions.creditRetryAttemptId,
      requiredAccountProxyConnectionId:
        queueOptions.requiredAccountProxyConnectionId,
      ...(queueOptions.acceptanceReceipt
        ? { acceptanceReceipt: queueOptions.acceptanceReceipt }
        : {}),
      // Watchers defer the root/steering decision to the host and therefore
      // have no optimistic renderer message, even when they arrive idle.
      emitUserPrompt:
        fromQueue ||
        dispatchRequest.initiationSource === 'automation' ||
        dispatchRequest.watcherFired !== undefined ||
        dispatchRequest.agentSent !== undefined,
    });
    return;
  }
  await sendWorktreeChatMessage(dispatchRequest, {
    getWindow,
    creditRetryAttemptId: queueOptions.creditRetryAttemptId,
    appAdvisorSurfaces: queuedAppAdvisorSurfaces,
    ...remoteControlOptions,
    ...(automationExecutionContext !== undefined
      ? { executionContext: automationExecutionContext }
      : {}),
    queueDispatch,
    ...(canCommit ? { canCommit } : {}),
    ...(beforeCommit ? { beforeCommit } : {}),
    ...(queueOptions.acceptanceReceipt
      ? { acceptanceReceipt: queueOptions.acceptanceReceipt }
      : {}),
    ...(queueOptions.requiredAccountProxyConnectionId !== undefined
      ? {
          requiredAccountProxyConnectionId:
            queueOptions.requiredAccountProxyConnectionId,
        }
      : {}),
    // Reports the handoff only once the provider accepted the prompt.
    onTurnAccepted,
  });
}

/**
 * Thrown by {@link buildExistingTabDispatchOptions} when the target tab does
 * not exist. Split out from the generic `Error` cases so callers for whom a
 * missing tab is an expected state — the portal send path, where a
 * browser-minted chat has no persisted tab yet — can treat it as "no
 * persisted options to apply" instead of a failure. The `readOnly` guard
 * still throws a plain `Error`: sending into a readonly tab is never valid.
 */
export class ExistingTabDispatchTargetNotFoundError extends Error {
  constructor() {
    super('Target chat for Worktree Session prompt could not be found.');
    this.name = 'ExistingTabDispatchTargetNotFoundError';
  }
}

/**
 * Resolves the dispatch options (provider/model/session/etc.) that an
 * existing chat tab's own settings imply, for callers that need to send a
 * message into that tab from outside the renderer (automations, resume
 * flows, portal sends). Throws `ExistingTabDispatchTargetNotFoundError` if
 * the tab is missing — a caller error for automations/resume flows, an
 * expected skip for portal sends into not-yet-persisted chats — and a plain
 * `Error` if the tab is `readOnly`.
 */
/**
 * Chain uuid a pending Claude fork resume must stop at. Transcript read
 * failures propagate so callers fail closed instead of silently resuming the
 * complete source session.
 */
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

/** Whether a request names a setting the live terminal chat would not apply. */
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

/**
 * The terminal settings check of a scheduled send, run before an
 * automation's own send is dispatched (CAN-4549): the shared port commits the
 * send before delivery, so the refusal must come first to keep its text.
 */
export async function assertTerminalChatAcceptsSettings(
  target: { projectId: string; worktreeId: string; chatId: string },
  settings: Partial<
    Pick<ChatSendMessageRequest, (typeof TERMINAL_CHAT_SETTING_FIELDS)[number]>
  >,
): Promise<void> {
  // CAN-10128: a daemon-served chat's settings are not main's to read, so
  // every answer but `main` refuses. A missing or archived chat arises here
  // only in a race: the dispatch options read before this already refused it.
  const { routeTaskChatSettingsRead } =
    await import('../project-discovery/runtime-state');
  const route = await routeTaskChatSettingsRead(
    target.projectId,
    target.worktreeId,
    target.chatId,
  );
  if (route.kind !== 'main') throw new TaskChatSettingsUnservedError();
  const tab = (
    await readChatTabsFile(target.projectId, target.worktreeId)
  ).tabs.find((candidate) => candidate.id === target.chatId);
  if (
    tab &&
    isTerminalBackedClaudeTab(tab) &&
    terminalChatSettingsDiffer(tab, settings)
  )
    throw new Error(TERMINAL_CHAT_SETTINGS_DIFFER_MESSAGE);
}

export const TARGET_CHAT_READONLY_MESSAGE = 'Target chat is readonly.';

/**
 * CAN-10128: every caller's read of a chat's stored dispatch settings goes
 * through the s2f gate here. Under the daemon route a served chat's settings (session, fork
 * and plugin fields) are not projected, so after the authoritative presence
 * and archive check this refuses instead of reading main's store: a missing
 * chat is not found, an archived one readonly, any other served chat
 * `TaskChatSettingsUnservedError`, and a failed or hung read unreadable. In
 * process, or for a scope the daemon does not serve, main's tabs file
 * answers as before.
 */
export async function buildExistingTabDispatchOptions(
  projectId: string,
  worktreeId: string,
  chatId: string,
): Promise<ExistingTabDispatchOptions> {
  return (await readExistingTabDispatch(projectId, worktreeId, chatId)).options;
}

/**
 * CAN-10147: the one gated read of a chat's stored tab and the dispatch
 * options built from it. The s2f gate answers first; main's tabs file is read
 * only for `main`, and the route is checked again once that read returned, so
 * a scope the daemon started serving meanwhile refuses instead of answering
 * main's copy (in process the route is fixed and the check is a no-op).
 */
export async function readExistingTabDispatch(
  projectId: string,
  worktreeId: string,
  chatId: string,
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
      throw new TaskChatSettingsUnservedError();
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

type ExistingTabDispatchOptions = Awaited<
  ReturnType<typeof dispatchOptionsFromTab>
>;

async function dispatchOptionsFromTab(
  projectId: string,
  worktreeId: string,
  chatId: string,
  tab: PersistedChatTab,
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
  // Stale session routing is ignored, not rewritten here (CAN-4200).
  const aiCreditsRouting = effectiveTabAiCreditsRouting(
    tab.aiCreditsRouting,
    billedProviderFor(tab.providerType, tab.executionHarness),
  );
  // Terminal-backed Claude chats are supported while the Claude TUI chats flag
  // is enabled: `sendWorktreeChatMessage` detects the interface mode and
  // forwards the prompt to the renderer's terminal send path instead of
  // running a Canopy-native SDK turn. When the flag is off, the persisted mode
  // and terminal-owned sdkSessionId are read-only ignored for this dispatch.

  // Resolve the point-in-time fork anchor only while its one-shot marker is
  // active. Durable `forkedFrom` provenance outlives that handoff and must not
  // turn a later archive-restore resume into a stale point-in-time fork.
  // `readChatTabsFile` hands back metadata-only tabs whose `messages`
  // getter throws unless the transcript was explicitly selected, so the
  // transcript is read through the canonical reader rather than off `tab`.
  // A missing or unreadable anchor is not safe to degrade to a plain resume:
  // the source session may have advanced beyond the fork's kept transcript.
  const resumePointRequired =
    tab.forkedFrom?.resumePointRequired === true &&
    sdkSessionId !== undefined &&
    tab.claudeForkSessionOnNextSend === true;
  const claudeForkResumeAt =
    sdkSessionId && tab.claudeForkSessionOnNextSend && resumePointRequired
      ? await resolveClaudeForkResumeAnchor(
          projectId,
          worktreeId,
          chatId,
          tab.forkedFrom?.atMessageId,
        )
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
    deferredToolsAllowed: tab.deferredToolsAllowed !== false,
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
    // The source session can advance between fork creation and this first
    // send, so the resume must name the last chain entry the fork kept.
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

/**
 * A desktop send that leaves the chat to this service. Omitting `chatId` lets
 * the send reuse the worktree's empty starter tab (see the reuse lookup in
 * `sendWorktreeChatMessageNow`) instead of minting a sibling beside it, which
 * is how a prompt automation starts the only chat in a worktree it just
 * created.
 */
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

/** Main-owned provenance can only be attached after trusted command intake. */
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

function buildPersistedUserMessage(
  request: TrustedWorktreeChatSendRequest,
  userMessageId: string,
  timestamp: number,
): PersistedChatMessage {
  // The same record every other writer stores for this request (CAN-8459).
  return buildUserMessage(
    {
      ...request,
      userMessageId,
      attachmentPromptContexts: getAttachmentPromptContexts(request),
    },
    timestamp,
  );
}

function upsertMessage(
  messages: PersistedChatMessage[],
  message: PersistedChatMessage,
): PersistedChatMessage[] {
  const index = messages.findIndex((candidate) => candidate.id === message.id);
  if (index === -1) return [...messages, message];
  return messages.map((candidate, candidateIndex) =>
    candidateIndex === index ? message : candidate,
  );
}

/**
 * Build the `RemoteControlChatTurnGroup[]` skeleton from a chat tab's persisted
 * messages. One group per user-message turn; all assistant messages up to
 * the next user message belong to that turn. The last assistant message in
 * each turn is treated as `final`; preceding assistant messages are
 * `intermediate` (collapsed by default on the renderer). The renderer can
 * use this to draw the same turn-group treatment the desktop uses.
 *
 * Returns `undefined` when the tab has no messages so the optional field is
 * omitted from the wire payload entirely.
 */
function deriveChatTurnGroups(
  tab: PersistedChatTab,
): RemoteControlChatTurnGroup[] | undefined {
  if (
    tab.transcript &&
    !Object.prototype.propertyIsEnumerable.call(tab, 'messages')
  )
    return undefined;
  if (tab.messages.length === 0) return undefined;
  // Only derive groups for the message window the portal transcript cache
  // actually holds (limitRemoteControlChatTranscript keeps the last
  // REMOTE_CONTROL_CHAT_TRANSCRIPT_MESSAGE_LIMIT). Groups referencing older messages
  // are dead weight on the wire — real worktrees carry thousands of messages,
  // and unbounded turn groups pushed worktree snapshots past the 1MiB portal
  // event cap, dropping the whole snapshot.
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

/**
 * Project the full selection refs (CAN-1219) so the portal plugins selector can
 * seed its checkboxes exactly. Only the selection-key fields are surfaced; the
 * MCP HTTP auth preferences are desktop-only runtime state and intentionally not
 * projected. Returns undefined when the tab has no selections.
 */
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

/**
 * Read the scheduled-send projection once per summary operation. Automations
 * imports chat-service for dispatch, so keep this edge deferred to avoid a
 * service initialization cycle.
 */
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
  /** 0-based index among chat-kind tabs; omitted from the entity when < 0. */
  order: number;
  /** Omit for streaming-only updates; pass an array for file-backed state. */
  pendingQuestions?: readonly PersistedPendingQuestion[];
  /**
   * Worktree and App Advisor chats are the Portal surfaces this builder
   * projects Cursor for (Cowork summaries project it in their own builder).
   * Required (not defaulted) so a future caller cannot silently advertise
   * the managed Cursor runtime on another surface by omitting it.
   * `listAppAdvisorChatSummaries` is the sole caller that passes
   * `'app-advisor'`.
   */
  surface: 'worktree' | 'app-advisor';
  scheduledMessagesIndex?: ReadonlyMap<
    string,
    RemoteControlChatScheduledMessages
  >;
  scheduledMessageChatKey?: (identity: ScheduledMessageChatIdentity) => string;
  /**
   * CAN-9908: the scope's turn and queue facts when core-daemon served it.
   * Main's chat state and queue are never built then.
   */
  daemon?: SessionDaemonChatScope;
}): RemoteControlChatSummaryEntity {
  const surface = input.surface;
  const inputSession = getInputSession(
    input.workspaceId,
    input.worktreeId,
    input.tab.id,
  );
  const steeringCapabilities = inputSession?.getSteeringCapabilities?.();
  const queueSnapshot = input.daemon
    ? daemonChatQueue(input.daemon, input.tab.id)
    : getChatQueueService()
        .getWorktreeSnapshots(input.workspaceId, input.worktreeId)
        .find((snapshot) => snapshot.chatId === input.tab.id);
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
  // Live turn state for this chat, read straight from the session manager
  // (a cheap in-memory map lookup; no probe). Projecting it is what lets a
  // portal that attaches MID-TURN show the working indicator at all -- the
  // live `turn_timer` frame only covers turns that start while the portal is
  // connected, and only portal-initiated ones (CAN-2525).
  const activeTurnSession = getActiveSessionInfos(
    input.workspaceId,
    input.worktreeId,
  ).find((session) => session.chatId === input.tab.id && session.turnActive);
  // The canonical turn decides (turn-state phase 41a): background work is
  // not a running turn, and a wake is one with no dispatched session turn.
  // CAN-9908: a daemon-served scope's canonical turn is the daemon's
  // (`runtimeByChatId[id].turn`); main holds no turn state there.
  const canonicalTurn = input.daemon
    ? input.daemon.turnByChatId[input.tab.id]
    : sessionChatTurnFromState(
        getChatStateService().getTurnState({
          projectId: input.workspaceId,
          worktreeId: input.worktreeId,
          chatId: input.tab.id,
        }),
      );
  const turnActive = summaryTurnActive(
    activeTurnSession !== undefined ||
      (input.daemon !== undefined &&
        daemonChatTurnActive(input.daemon, input.tab.id)),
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
  // Sent whenever canonical state exists, zero included, so a delta clears it.
  const backgroundTasks = canonicalTurn
    ? sessionChatBackgroundTasks(canonicalTurn)
    : undefined;
  const lastMessageAt = input.tab.transcript
    ? input.tab.transcript.lastMessageAt
    : input.tab.messages[input.tab.messages.length - 1]?.timestamp;
  // Mirror the desktop composer: after a switch to Antigravity, the old
  // limit still matters to the account but no longer blocks this chat.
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
    // A session that applies setters only from its next turn says so, with
    // the running turn's settings, so a composer can show a change as pending.
    ...(activeTurnSession?.settingApplication
      ? { settingApplication: { ...activeTurnSession.settingApplication } }
      : {}),
    ...(turnActive && activeTurnSession?.turnSettings
      ? { turnSettings: { ...activeTurnSession.turnSettings } }
      : {}),
    ...(canonicalTurn ? { turnPhase: canonicalTurn.phase } : {}),
    ...(backgroundTasks !== undefined ? { backgroundTasks } : {}),
    ...(canonicalTurn
      ? {
          // Main's open approvals. CAN-9908: a daemon-launched turn raises
          // none yet (its turn harness denies every ask but the bound
          // AskUserQuestion), so this stays accurate on the daemon route
          // until daemon turns can wait on an approval; then it must read the
          // daemon's approvals instead (see PR #15256 known differences).
          awaitingApproval: hasPendingApprovalForChat({
            projectId: input.workspaceId,
            worktreeId: input.worktreeId,
            chatId: input.tab.id,
          }),
          // Omitted when the index is unknown, rather than reported as 0.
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
    // The Portal tray's delegates row (turn-state phase 41e).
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
    // Authoritative tab-bar order = the tab's position among chat tabs (parity
    // with desktop, incl. manual reorders). `lastMessageAt` reflects recency and
    // must NOT drive tab order — chatting in a tab would otherwise slide it to
    // the end. `createdAt` is the secondary key for desktops that predate
    // `order`; a brand-new empty chat's `lastMessageAt` falls back to its
    // `createdAt`, so ordering by recency would wrongly float it around.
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
    executionHarness: input.tab.executionHarness,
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
    // Projected composer state (CAN-1217) so the portal chips seed from and
    // reconcile against desktop-side flips.
    planMode: input.tab.planMode,
    forkContext: input.tab.forkedFrom?.modelContext ?? null,
    // The close guard's own state, so a controller's close count matches it.
    // Always sent, so a delta clears it when the plan exit resolves.
    planExitPending: input.tab.pendingPlanExit != null,
    // CAN-9908: the revision wait is main's in-memory proposal state. A
    // daemon-served scope has none in main: the daemon's tab fields decide.
    planReview: projectRemoteControlPlanReview(
      surface,
      input.tab,
      input.daemon === undefined &&
        getChatStateService().isProposalRevisionPending(
          { projectId: input.workspaceId, worktreeId: input.worktreeId },
          input.tab.id,
          input.tab.pendingPlanExitRequestId,
        ),
    ),

    // Modern canonical field first: settings patches update
    // `modelConfig.thinkingLevel`; the top-level field is legacy read-compat.
    thinkingLevel:
      input.tab.modelConfig?.thinkingLevel ?? input.tab.thinkingLevel,
    fastMode: input.tab.modelConfig?.fastMode,
    speed: readCodexSpeedRecord(input.tab.modelConfig),
    model: input.tab.model,
    ...(input.tab.modelSelectionMode === 'auto'
      ? { modelSelectionMode: 'auto' as const }
      : {}),
    ...(surface === 'worktree' && isDesktopModelRoutingSupported()
      ? { modelRoutingSupported: true as const }
      : {}),
    // Worktree and App Advisor chats both dispatch Cursor on the desktop's
    // managed runtime, so their projections carry the Cursor rows and the
    // runtime-connected key. Cowork stays native-auth-only (it refuses
    // Cursor), which is why that peek keeps the key out.
    providerAvailability: peekRemoteControlProviderAvailability(),
    ...(pluginSelections ? { pluginSelections } : {}),
    ...(pluginSelectionsDetail ? { pluginSelectionsDetail } : {}),
    deferredToolsAllowed: input.tab.deferredToolsAllowed !== false,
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

/**
 * A cowork chat's summary changed: stale the desktop session snapshot so its
 * standalone chat row is re-read. Other scopes have no standalone row.
 */
function invalidateCoworkChatSummary(workspaceId: string): void {
  // Default Bot only: App Advisor chats have no standalone chat row.
  if (workspaceId === APP_ADVISOR_PROJECT_ID) return;
  if (!isCoworkWorkspace(workspaceId)) return;
  requestDesktopSessionSnapshotInvalidation('standalone-chat.tab-summary');
}

/** Resolves whether the tab still held any of the consumed instructions. */
async function consumePersistedPendingSystemInstructions(input: {
  workspaceId: string;
  worktreeId: string;
  chatId: string;
  instructionIds: readonly string[];
}): Promise<boolean> {
  const consumedIds = new Set(input.instructionIds);
  return enqueueChatTabMutation(
    input.workspaceId,
    input.worktreeId,
    async (): Promise<boolean> => {
      const result = await getChatStateService().updateCompatibilityTab(
        { projectId: input.workspaceId, worktreeId: input.worktreeId },
        input.chatId,
        (tab) => {
          if (!tab.pendingSystemInstructions?.length) return null;
          const remaining = tab.pendingSystemInstructions.filter(
            (instruction) => !consumedIds.has(instruction.id),
          );
          if (remaining.length === tab.pendingSystemInstructions.length) {
            return null;
          }
          const updatedTab: PersistedChatTab = { ...tab };
          if (remaining.length > 0) {
            updatedTab.pendingSystemInstructions = remaining;
          } else {
            delete updatedTab.pendingSystemInstructions;
          }
          return updatedTab;
        },
        `consume-system-instructions:${input.chatId}:${Array.from(consumedIds).sort().join(',')}`,
        { metadataOnly: true },
      );
      return result.updated;
    },
  );
}

const HANDED_OFF_SAVE_RETRIES = 3;

/**
 * Clears the one-shot instructions a handed-off prompt carried (CAN-9973).
 * The provider has the prompt, so a failure is logged and tried again a few
 * times, never thrown: a rejected send would free a running chat.
 */
async function consumeHandedOffInstructions(
  input: Parameters<typeof consumePersistedPendingSystemInstructions>[0],
  attempt = 0,
): Promise<void> {
  try {
    if (await consumePersistedPendingSystemInstructions(input))
      invalidateCoworkChatSummary(input.workspaceId);
  } catch (error) {
    logMainProcessWarn(
      '[chat-service] Failed to clear accepted turn system instructions',
      {
        projectId: input.workspaceId,
        worktreeId: input.worktreeId,
        chatId: input.chatId,
        error,
      },
    );
    if (attempt < HANDED_OFF_SAVE_RETRIES)
      setTimeout(
        () => void consumeHandedOffInstructions(input, attempt + 1),
        500 * 2 ** attempt,
      ).unref();
  }
}

export function assertWorktreeChatSendNotSplitLocked(
  projectId: string,
  worktreeId: string,
): NonNullable<ReturnType<typeof resolveWorktreeTargetIds>> {
  // Keep the split-lock guard at the service chokepoint so backend automation
  // and Portal sends cannot bypass the renderer IPC handler's equivalent check.
  // Managed chats persist under sentinel IDs but borrow a real worktree, so
  // enforce the lock against that resolved worktree rather than the sentinel.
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

/**
 * CAN-10128: the stored facts of a legacy tab that the reuse rule reads, the
 * same facts the core snapshot carries for agent creation.
 */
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

/**
 * The existing send-without-chatId empty-tab policy, shared by creation. One
 * rule over stored facts, whether they come from a legacy tab or from the
 * core snapshot (CAN-10128).
 */
export function isReusableEmptyChat(chat: ReusableChatFacts): boolean {
  return (
    chat.kind === 'chat' &&
    chat.messageCount === 0 &&
    !isTerminalBackedInterfaceMode(
      getEffectiveClaudeChatInterfaceMode(chat.interfaceMode),
    )
  );
}

function isReusableEmptyChatTab(tab: PersistedChatTab): boolean {
  return isReusableEmptyChat(reusableChatFacts(tab));
}

/** An empty Antigravity chat that only inherited the default model. */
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

/**
 * Persist the tab a later `sendWorktreeChatMessage` with the same request
 * adopts, before that send, through the same chat state owner. A no-op for an
 * existing tab. A request that preserves the active tab creates it in the
 * background.
 */
export async function reserveWorktreeChatForSend(
  request: ChatSendMessageRequest,
): Promise<void> {
  await getChatStateService().ensureChatForTrustedSend(request);
}

/**
 * The approval policy a send to this existing chat runs its turn with: the
 * mode the send resolves (the tab's mode, clamped to its live turn's mode,
 * else the persisted defaults of its workspace and surface), the session
 * grants approved in the chat, which the tab holds before they take effect,
 * and its execution root. An archived chat's are the ones its archive holds.
 */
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
  // An archived chat's accepted messages are still held to its own approvals
  // (CAN-9967), never the wider defaults a missing tab reads. Live again
  // last: a restore can land between the two reads.
  const tab =
    (await readLiveTab()) ?? (await readArchivedTab()) ?? (await readLiveTab());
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

/**
 * The directory a chat's turns run in, which its approval session uses as
 * the root Auto writes within and relative rules resolve against. Undefined
 * when the worktree record no longer resolves.
 */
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

/**
 * The chats among `chatIds` in one worktree or Work Entry whose turns their
 * managed Claude Code terminal drives, which a revisioned send refuses
 * (`resolveTerminalDrivenChat`, the rule `authorizeSend` applies).
 */
export async function listTerminalDrivenChatIds(
  target: Pick<ChatSendMessageRequest, 'projectId' | 'worktreeId'>,
  chatIds: readonly string[],
): Promise<string[]> {
  if (chatIds.length === 0) return [];
  const tabsFile = await readChatTabsFile(target.projectId, target.worktreeId, {
    chatIds: [...chatIds],
  });
  const driven = await Promise.all(
    chatIds.map(async (chatId) =>
      (await resolveTerminalDrivenChat({
        projectId: target.projectId,
        worktreeId: target.worktreeId,
        tab: tabsFile.tabs.find((tab) => tab.id === chatId),
      }))
        ? chatId
        : null,
    ),
  );
  return driven.filter((chatId): chatId is string => chatId !== null);
}

/** Whether the canonical transcript contains this message, regardless of role. */
export function isWorktreeChatMessageCommitted(
  target: Pick<ChatSendMessageRequest, 'projectId' | 'worktreeId' | 'chatId'>,
  messageId: string,
): Promise<boolean> {
  return getChatStateService().hasTranscriptMessage(
    { projectId: target.projectId, worktreeId: target.worktreeId },
    target.chatId,
    messageId,
  );
}

export async function sendWorktreeChatMessage(
  request: TrustedWorktreeChatSendRequest,
  options: ChatServiceOptions = {},
): Promise<{ ok: true; chatId: string }> {
  return getChatStateService().runWithScopeActivity(
    {
      projectId: request.projectId,
      worktreeId: request.worktreeId,
    },
    () => sendWorktreeChatMessageNow(request, options),
  );
}

/**
 * Stamps a send with its model pin (resolveSendModelPin). The pin's admission
 * input is never saved. The returned harness is checked against the host-owned
 * one, but rides onto the queue row when that is unset, so on a chat with no
 * saved harness it is a fresh pin, as in pinSendModelLocked.
 */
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
    // Before the policy and billing gates: while the assignments are unread
    // the pin is left to the send's own pin below, which refuses after them.
    executionHarness:
      existingTab?.executionHarness === undefined
        ? resolveFreshPinHarness(sendModelPin, { intent: 'send-preparation' })
        : getExecutionHarnessForModel(sendModelPin),
  };
}

/** The refused-input record's wallet, from the preflight's credits read. */
function refusedInputOwner(owner: WorkOwner | undefined): {
  billingOwner?: string;
} {
  return owner === undefined
    ? {}
    : { billingOwner: serializeWorkspaceContext(owner) };
}

/**
 * CAN-5727: a send its billing preflight refused for credits. The workflow
 * step that chose the input's ID reads the refusal back, whatever layer
 * turned the error into a plain refusal. A queued input refused as the queue
 * drains is restored to the queue and never starts a turn, so the chat also
 * records it among its refused inputs, where a reply wait watching it sees
 * the refusal. Recording is best effort: the refusal itself still throws.
 */
export async function noteCreditsRefusedSend(
  request: TrustedWorktreeChatSendRequest,
  chatId: string,
  model: ChatModel,
  refusal: { credits: ConcreteModelCreditsRefusal; dequeued: boolean },
): Promise<void> {
  const userMessageId = request.userMessageId;
  if (!userMessageId) return;
  noteSendCreditsRefusal(userMessageId, refusal.credits);
  if (!refusal.dequeued) return;
  const { billingOwner } = refusal.credits;
  // A concrete model's sign-in names its own provider, never `either`.
  const signInProvider =
    refusal.credits.signInProvider === 'either'
      ? undefined
      : refusal.credits.signInProvider;
  const provider =
    signInProvider ??
    (getProviderForModel(model) === 'codex' ? 'codex' : 'claude');
  const detectedAt = Date.now();
  await getChatStateService()
    .updateCompatibilityTab(
      { projectId: request.projectId, worktreeId: request.worktreeId },
      chatId,
      (tab) =>
        (tab.aiCreditsRefusedInputs ?? []).some(
          (entry) => entry.userMessageId === userMessageId,
        )
          ? null
          : {
              ...tab,
              aiCreditsRefusedInputs: [
                ...(tab.aiCreditsRefusedInputs ?? []),
                {
                  userMessageId,
                  provider,
                  detectedAt,
                  ...(signInProvider === undefined
                    ? {}
                    : { signInResolves: true as const }),
                  ...refusedInputOwner(billingOwner),
                },
              ].slice(-AI_CREDITS_REFUSED_INPUTS_MAX),
            },
      undefined,
      { metadataOnly: true },
    )
    .catch((error: unknown) => {
      logMainProcessWarn(
        '[chat] Could not record a queued input refused for credits:',
        error,
      );
    });
}

async function sendWorktreeChatMessageNow(
  request: TrustedWorktreeChatSendRequest,
  options: ChatServiceOptions,
): Promise<{ ok: true; chatId: string }> {
  const canCommit =
    options.canCommit ?? options.queueDispatch?.authorization?.canDispatch;
  const beforeCommit =
    options.beforeCommit ?? options.queueDispatch?.authorization?.beforeCommit;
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
  // Before the tabs are read, so no tab is minted in a legacy plan chat scope.
  assertChatScopeAcceptsTurns(request.projectId, request.worktreeId);
  if ('activePlan' in request) parseChatActivePlanContext(request.activePlan);
  const splitLockTarget = assertWorktreeChatSendNotSplitLocked(
    request.projectId,
    request.worktreeId,
  );

  const authorizedRemoteControlDispatch = options.queueDispatch !== undefined;
  if (
    !authorizedRemoteControlDispatch &&
    !options.preserveTransientRetry &&
    request.chatId
  ) {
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
    // Default Bot only: only the Orchestrator reserves the legacy global slot.
    if (
      request.projectId === APP_ADVISOR_PROJECT_ID &&
      request.worktreeId === APP_ADVISOR_WORKTREE_ID
    ) {
      throw new Error('App Advisor legacy global chats are read-only.');
    }
    // A Bot's Primary scope ('home') is not a Work Entry (D15, canopy#22).
    // It takes a send for the Bot's current Primary and for a live chat tab a
    // person added beside it while the Bot has a Primary (owner decision
    // 2026-12-03), never a chat ID with no tab, so no caller mints a tab
    // there; every other Bot scope must be a Work Entry (R1-D02).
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
    { chatIds: request.chatId ? [request.chatId] : [] },
  );
  // A send without a chatId (portal New Task delivery, automations) used to
  // always mint a fresh tab. Reuse an existing EMPTY chat tab instead: the
  // desktop renderer seeds a default empty tab when it hydrates a fresh
  // worktree (immediate since CAN-1304's create broadcast), and minting a
  // sibling left a phantom "New Chat" tab on both surfaces. Terminal-backed
  // tabs are excluded — a native SDK turn must not fight the managed terminal
  // that owns the tab's session.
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
  // Settle the model, including one stored on the chat, before the tab and the
  // prompt are written.
  request = await withSendModelPin(request, existingTab, storedModel, chatId);
  // A chat-id-less send (portal/mobile New Task, automations) is policed by
  // its caller against the PROVIDER DEFAULT, because the reusable empty tab
  // above is invisible to that preflight — it has no chat id to look up. If
  // that tab was seeded with a model the policy has since blocked, spreading
  // `...existingTab` below would persist the blocked model onto a chat that
  // actually runs the permitted default: the chat succeeds while displaying a
  // blocked selection, and its NEXT send is refused because the preflight can
  // finally see the tab.
  //
  // Drop the stale model so the label matches what runs. This is not
  // "substitute over refuse" — the user picked nothing for this send, and the
  // turn was always going to run the default. Only the empty-tab reuse case is
  // affected; an explicit `chatId` or an explicit `request.model` is judged by
  // the caller and left alone.
  // Keyed on the tab being EMPTY rather than on `reusedEmptyTab`, because the
  // queued-dispatch path re-enters with the chat id already resolved — at
  // which point the reuse lookup is skipped but the tab is still the same
  // never-used one.
  //
  // Cleared whether or not the stale model is blocked, because dispatch
  // ignores it either way: `dispatchWorktreeChatTurn` resolves
  // `options.model ?? modelDefaults[provider]`, and a chat-id-less send
  // carries no tab options — so the provider DEFAULT runs regardless of what
  // this tab says. Keeping the stale value left the chat advertising a model
  // that never ran and silently switched the NEXT send onto it. Clearing does
  // not discard a selection the user was getting; it stops the UI claiming one
  // they were not.
  //
  // The blocked case is the same bug with policy consequences: the chat also
  // displayed a forbidden model and its next send was refused. Both are
  // covered by one rule.
  //
  // Note the Portal preflight cannot see this tab (no chat id to look up), and
  // automation sends reach `sendWorktreeChatMessage` with no preflight at all
  // — so aligning persisted state with the dispatched model has to happen
  // here, not at a caller.
  const clearStaleEmptyTabModel =
    existingTab?.model != null &&
    storedMessageCount === 0 &&
    request.model == null &&
    !(
      existingTab.modelExplicitlyChosen === true &&
      getProviderForModel(existingTab.model) !== undefined
    );
  // An ESTABLISHED tab needs the same alignment when its persisted model no
  // longer resolves to a provider (removed or renamed after the tab last ran)
  // even when the tab also persisted provider evidence. The portal adapter discards that
  // model from its OWN dispatch options (`chat-adapter.ts`), but this service
  // reloads the tab from disk — so without a reset here the model-less send
  // runs a resolved default while the persisted model, harness, model
  // configuration, and session fields survive, advertising routing the turn
  // is not running and echoing back into every later send. A provider cannot
  // make an unknown model resumable, and retaining it would let the service
  // reload routing state that the adapter already rejected. Gated on BOTH
  // catalogs being hydrated so a cold registry or gateway catalog cannot
  // misjudge a legitimate model as stale and destroy real tab state.
  const clearStaleUnroutableTabModel =
    existingTab?.model != null &&
    request.model == null &&
    hasHydratedModelRegistry() &&
    hasHydratedGatewayCatalog() &&
    getProviderForModel(existingTab.model) === undefined;
  const clearStaleTabModel =
    clearStaleEmptyTabModel || clearStaleUnroutableTabModel;
  if (clearStaleUnroutableTabModel && existingTab) {
    // Callers that fold the tab's own persisted fields into the request
    // (the portal adapter via `buildExistingTabDispatchOptions`, renderer
    // sends via the tab store) echo the discarded state back on this very
    // send. Drop each field only when it IS that echo — a caller-supplied
    // value that differs from the tab's is an explicit choice and survives.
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
  const startsNewTrackedChat =
    !existingTab ||
    existingTab.newChatStartedWatcherPending === true ||
    storedMessageCount === 0;
  const appAdvisorSurfaces = isBotProjectId(request.projectId)
    ? options.appAdvisorSurfaces
    : undefined;
  if (isBotProjectId(request.projectId) && !appAdvisorSurfaces) {
    throw new Error(
      'Cannot dispatch an App Advisor scheduled message without App Advisor surfaces.',
    );
  }

  // Scheduled/automation prompts targeting a terminal-backed Claude chat
  // must not run a Canopy-native SDK turn — the managed terminal owns the
  // sdkSessionId. Forward to the renderer's terminal send path, which queues
  // the prompt until the terminal turn is idle and relaunches reaped
  // terminals with the prompt as the CLI's initial argument.
  const existingTabSource = existingTab?.model
    ? getModelSource(existingTab.model)
    : existingTab?.providerType === 'claude' ||
        existingTab?.providerType === undefined
      ? 'claude-managed'
      : undefined;
  const initiationSource =
    'initiationSource' in request ? request.initiationSource : undefined;
  // Portal (web) chat sends don't carry `approvalMode` yet — only desktop's
  // `ChatSendMessageRequest` does — so narrow the same way `initiationSource`
  // does above rather than accessing it on the union directly.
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

  // Refuse a blocked model here, before EITHER exit from this function: the
  // terminal-forwarding branch below returns without reaching
  // `getOrCreateSession`, and the ordinary path writes the user message before
  // it. Automations (`automations/service.ts`) call this service directly with
  // no adapter preflight, and a queued send is validated when the command
  // arrives but drains later — after an administrator may have blocked the
  // model. Both re-enter here with a concrete `request.model`.
  //
  // Only `request.model` is judged, because that is the only model this
  // service dispatches. A routable saved selection inherited above goes
  // through the same checks as a caller-supplied model.
  //
  // The provider DEFAULT is deliberately not resolved here: that chain lives
  // in `dispatchWorktreeChatTurn` (and differs for cowork), so duplicating it
  // would create a second source of truth. The default case still reaches
  // `getOrCreateSession`, which fail-closes before any turn starts; what this
  // adds is that nothing is forwarded or persisted first.
  //
  // A live terminal session is not retroactively killed by a policy change —
  // `buildClaudeTerminalLaunchConfig` gates the model when the session LAUNCHES
  // so one can never start blocked. This stops a new automation prompt from
  // being fed to a session whose model has since been blocked.
  const policyOwner = await resolveAiCreditsScopeOwner({
    kind: 'work',
    projectId: request.projectId,
    worktreeId: request.worktreeId,
    ...(request.chatId ? { chatId: request.chatId } : {}),
  });
  // A built-in model this account can't pay for (signed out, no AI Credits)
  // runs as the same model on the user's Personal AI gateway instead of being
  // refused. Before every gate below, so they judge the model that runs, and
  // the tab is stamped with it. Covers chats, automations, hooks and workflow
  // sends, which all reach this service with a concrete `request.model`.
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
      // A carried harness belongs to the built-in model (`sendModelPin`
      // stamps it); the echo check below compares it with the new model's.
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
  // After the policy gate, so a model that is both gets the policy message.
  await assertTurnModelGatewayRoute(
    request.model,
    request.providerType ??
      (request.model ? getProviderForModel(request.model) : undefined),
    policyOwner,
    'before-save',
  );

  // A concrete model whose every lane is confirmed dead is refused here, as
  // cowork and the Portal adapter already do (CAN-5233): past this point the
  // tab and the user message are written before dispatch aborts with
  // `no_billing_source`. Only `request.model` is judged, for the reason given
  // at the policy gate above: with none, dispatch resolves the model. The
  // implicit-default dead end is refused by the Portal
  // adapter and by dispatch's `NoDispatchableModelError`. After the policy
  // gate, so a model that is both blocked and billing-dead gets the policy
  // message. A Portal send (judged in the adapter) and a queued send (judged
  // at enqueue) are judged again on re-entry; the second pass reuses the
  // cached sign-in answer.
  const billingJudgedModel = request.model;
  if (billingJudgedModel) {
    const billingRefusal = await turnDispatchTiming.measure(
      'auth_preflight',
      () =>
        resolveSendBillingRefusal({
          concreteModel: billingJudgedModel,
          credentialScope: {
            workspaceId: request.projectId,
            workOwnerSession: {
              projectId: request.projectId,
              worktreeId: request.worktreeId,
              chatId,
            },
          },
        }),
    );
    if (billingRefusal instanceof SendCreditsRefusedError)
      await noteCreditsRefusedSend(request, chatId, billingJudgedModel, {
        credits: billingRefusal.credits,
        dequeued: options.queueDispatch?.dequeued === true,
      });
    if (billingRefusal !== null) throw billingRefusal;
  }

  // Same placement rule as the model-policy gate directly above, for the same
  // reason: refuse before EITHER exit from this function — the terminal-
  // forwarding branch below returns without reaching `getOrCreateSession`, and
  // the ordinary path writes the tab and the user message before it.
  //
  // Only the selections this service actually dispatches are judged
  // (captured live selections for a live-session send, otherwise the pending
  // request selections filled by the Portal adapter and automations), mirroring
  // how `request.model` is the only model judged above. The preflight is
  // cached-only and issues no network, subprocess, or browser call — see
  // `lib/auth-preflight.ts` (CAN-399/CAN-492) — so a dependency whose cached
  // state is merely unknown falls through and gets dispatch's own error.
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
      // A remote send carries no automation facts.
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
      ...(authRequest.pluginSelections
        ? { pluginSelections: authRequest.pluginSelections }
        : {}),
      ...(authRequest.providerType
        ? { providerType: authRequest.providerType }
        : {}),
    }),
  );

  // Track real user work independently of the retired checklist. Refused sends
  // and Canopy-owned assistant surfaces do not count as activation.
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
  // The queue picked terminal delivery from an earlier read. If the chat has
  // left terminal mode since, send nothing: the queue keeps the row and
  // drains it again through the live mode, so no second row (CAN-8900). A
  // controller that unpaired during the read is refused, not retried.
  if (
    options.expectTerminalDelivery &&
    !(existingTab && isTerminalBackedClaudeTab(existingTab))
  ) {
    assertChatPairingAuthorized(canCommit);
    throw new AutoModelRoutingInProgressError();
  }
  if (
    existingTab &&
    isTerminalBackedClaudeTab(existingTab) &&
    (initiationSource === 'automation' ||
      trustedAgentRequest !== undefined ||
      implementsPlan)
  ) {
    assertChatPairingAuthorized(canCommit);
    // Another computer's plan implementation is never typed into this
    // computer's managed terminal (CAN-8775). The send itself names its
    // sender with the host-only remoteInput mark, which it keeps through the
    // queue; a dispatch's pairing check may be a remote Run now actor's, which
    // doesn't make this computer's own row remote. This final refusal comes
    // before the settings check, so stale settings can't make it a retry.
    if (
      implementsPlan &&
      'remoteInput' in request &&
      request.remoteInput === true
    )
      throw new TerminalDeliveryRefusedError();
    // The terminal event carries prompt content only. Forwarding a request
    // whose settings differ from the live tab would acknowledge a successful
    // automation while the terminal executes with its old model, permissions,
    // or plugins. Refuse it before delivery; a trusted user can apply the
    // settings in the chat and then schedule the prompt again.
    // A queued send still matches when the chat moved between two
    // terminal-backed modes since it was queued.
    if (
      terminalChatSettingsDiffer(
        existingTab,
        options.expectTerminalDelivery
          ? { ...request, interfaceMode: existingTab.interfaceMode }
          : request,
      )
    )
      throw new Error(TERMINAL_CHAT_SETTINGS_DIFFER_MESSAGE);
    const nativeAutomationInput =
      request.nativeAutomationRunInputId === userMessageId;
    // A Stop on the queued send: retain and type nothing; the queue settles
    // the row as stopped. An immediate send withdraws its own prompt.
    if (options.expectTerminalDelivery && options.isStopped?.())
      throw new AutoModelRoutingInProgressError();
    if (trustedAgentRequest && !nativeAutomationInput) {
      await getChatStateService().retainTrustedTerminalInput(
        trustedAgentRequest,
        canCommit,
        beforeCommit,
      );
    }
    // A terminal chat's prompt is typed by the App Advisor window's terminal,
    // so that window is a precondition here, not just a presentation. A Stop
    // that landed while it was set up wins over its failure, so the queue
    // settles the retained input as stopped.
    try {
      await appAdvisorSurfaces?.ensureAppAdvisorWindow();
    } catch (error) {
      if (options.isStopped?.())
        throw new AutoModelRoutingInProgressError(undefined, error);
      throw error;
    }
    assertChatPairingAuthorized(canCommit);
    const target = {
      projectId: request.projectId,
      worktreeId: request.worktreeId,
      chatId,
    };
    if (implementsPlan) {
      const { MAX_TERMINAL_WRITE_BYTES, TerminalServiceError } =
        await import('./terminal-service');
      // Reject a known transport refusal before acknowledging the handoff,
      // while canonical admission can still restore previous plan evidence.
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
    if (
      nativeAutomationInput &&
      !(await getChatStateService().retainNativeAutomationTerminalInput(
        trustedAgentRequest ?? { ...request, ...target, userMessageId },
        canCommit,
        beforeCommit,
      ))
    )
      return { ok: true, chatId };
    let transportStarted = false;
    const deliver = (): ReturnType<typeof sendToWindowDetailed> => {
      assertChatPairingAuthorized(canCommit);
      beforeCommit?.();
      // A Stop during window setup: the queue settles the row as stopped.
      if (options.isStopped?.()) throw new AutoModelRoutingInProgressError();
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
      // Stop won before the send: withdraw the agent's saved input so its row
      // never stays sending. A pairing refusal keeps it for the row's retry.
      if (
        trustedAgentRequest &&
        !nativeAutomationInput &&
        !transportStarted &&
        error instanceof AutoModelRoutingInProgressError
      ) {
        // A failed withdraw is logged and never hides the Stop (CAN-8931).
        try {
          await getChatStateService().cancelRetainedTerminalAgentInput(
            target,
            userMessageId,
          );
        } catch (withdrawError) {
          logMainProcessWarn(
            '[chat] Could not withdraw a stopped terminal agent input:',
            withdrawError,
          );
        }
      }
      if (nativeAutomationInput) {
        if (transportStarted) {
          await getChatStateService().observeNativeAutomationTerminalInput(
            target,
            userMessageId,
            'unknown',
          );
        } else {
          cancelTerminalPresentationTurn(presentationKey, userMessageId);
          await getChatStateService().cancelRetainedTerminalAgentInput(
            target,
            userMessageId,
          );
        }
      }
      throw error;
    }
    if (!delivery.delivered) {
      cancelTerminalPresentationTurn(presentationKey, userMessageId);
      if (nativeAutomationInput)
        await getChatStateService().cancelRetainedTerminalAgentInput(
          target,
          userMessageId,
        );
      throw new Error(
        `Cannot deliver a scheduled prompt to a Claude Code terminal chat without a ${BRAND.displayName} window.`,
      );
    }
    // The terminal has the prompt: a later save that fails never makes it
    // read as unsent (CAN-9973).
    options.onTurnAccepted?.();
    if ('autoResume' in request && request.autoResume) {
      // Keep attribution in the main-owned transcript even if terminal replay
      // later supplies only provider text. The marker describes the accepted
      // application prompt, not a successful provider reply.
      await getChatStateService()
        .ingestProviderEvent({
          projectId: request.projectId,
          worktreeId: request.worktreeId,
          chatId,
          data: {
            type: 'canopy_user_prompt',
            original_text: request.text,
            canopy_turn_user_message_id: userMessageId,
            canopy_resumes_interrupted_turn: true,
            canopy_resumes_user_message_id:
              request.autoResume.resumesUserMessageId,
            canopy_persisted_messages: [
              buildPersistedUserMessage(request, userMessageId, Date.now()),
            ],
          },
          turnUserMessageId: userMessageId,
        })
        .catch((error: unknown) => {
          logMainProcessWarn(
            '[chat-service] Failed to save a resumed terminal prompt',
            error,
          );
        });
    }
    if (!options.preserveUsageLimitRegistry)
      await clearUsageLimitedChat(
        {
          projectId: request.projectId,
          worktreeId: request.worktreeId,
          chatId,
        },
        { onlyIfDetectedBefore: resumeCleanupBefore },
      );
    // As for a queued terminal send: the terminal gates its own turns and
    // never reports them to the host queue, so release this turn now rather
    // than leave its gate to a session that does not hold it (CAN-9948).
    if (options.queueDispatch !== undefined)
      getChatQueueService().onTurnTerminal(
        {
          projectId: request.projectId,
          worktreeId: request.worktreeId,
          chatId,
        },
        'complete',
        userMessageId,
      );
    return { ok: true, chatId };
  }

  // An existing chat's saved mode is the send's authority and the request
  // can only narrow it; a new chat starts at the mode it is created with.
  // The turn re-reads the saved tab when it starts (CAN-4469).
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
    existingTab?.sessionApprovalRules ?? [],
    requestSessionApprovalRules,
  );
  const now = Date.now();
  const createdAt = new Date(now).toISOString();
  const interfaceMode =
    'interfaceMode' in request
      ? getPersistedClaudeChatInterfaceMode(request.interfaceMode)
      : undefined;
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
      // A harness the send carries for the dropped model rides onto the
      // queue row without it, so it is that model's pin.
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
  const modelConfigForTab =
    'turnOverride' in request &&
    request.turnOverride?.modelConfig?.thinkingLevel === 'persistent'
      ? undefined
      : modelConfig;
  const keepsTabRouting = !clearStaleTabModel && !switchesProvider;
  const changedModelHarness =
    request.model && request.model !== existingTab?.model
      ? resolveFreshPinHarness(request.model, { intent: 'send' })
      : undefined;
  // The tab model's harness is this send's pin unless the send names another
  // model that has a harness; then it is only compared (switchesHarness).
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
  // Comparison only: never saved, so it skips the helper.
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
  const userMessage = buildPersistedUserMessage(request, userMessageId, now);
  const automationInfoMessage = buildAutomationInfoMessage(
    request,
    userMessageId,
    existingTab?.messages,
  );
  const selectedTab: PersistedChatTab = existingTab
    ? {
        ...existingTab,
        // Only an empty placeholder gets a first-prompt preview. Meaningful
        // creation names are saved names and must remain ineligible for naming.
        ...((existingTab.transcript?.messageCount ??
          existingTab.transcript?.committedMessageCount ??
          existingTab.messages.length) === 0 &&
        (explicitTitle !== undefined ||
          existingTab.title.trim() === '' ||
          existingTab.title.trim().toLowerCase() === 'new chat')
          ? {
              title: explicitTitle ?? firstLineTitle(request.text),
              ...(explicitTitle && existingTab.customTitle === undefined
                ? { customTitle: explicitTitle }
                : {}),
              // The first-line label is a preview; keep the chat eligible
              // for its one initial generated title unless an explicit
              // title saved a name or naming already closed.
              automaticTitleState:
                explicitTitle !== undefined ||
                existingTab.automaticTitleState === 'closed'
                  ? ('closed' as const)
                  : ('pending' as const),
            }
          : {}),
        messages: automationInfoMessage
          ? upsertMessage(
              upsertMessage(existingTab.messages, automationInfoMessage),
              userMessage,
            )
          : upsertMessage(existingTab.messages, userMessage),
        // Drop a stale selection off a reused empty tab (see above) so the tab
        // never advertises settings the turn is not running. `thinkingLevel`
        // and `modelConfig` go with the model because they are tied to it —
        // `fastMode` is Codex-only, and thinking is clamped per MODEL via
        // `clampThinkingLevelForModel` (the level vocabulary itself is
        // shared) — so leaving them would apply the cleared model's
        // configuration to the replacement default on the NEXT send. Written as `undefined` rather than deleted so they override
        // the `...existingTab` spread, and placed BEFORE every request spread
        // so an explicitly supplied value still wins.
        ...(clearStaleTabModel || switchesProvider
          ? {
              model: undefined,
              providerType: undefined,
              executionHarness: undefined,
              thinkingLevel: undefined,
              modelConfig: undefined,
            }
          : {}),
        // Interface mode and the managed-terminal handle are Claude-owned:
        // the set_model reducer clears both on provider switches, and this
        // send-path reset must match or the tab keeps advertising a
        // terminal-backed mode its new provider cannot run.
        ...(switchesProvider
          ? { interfaceMode: undefined, claudeTerminal: undefined }
          : {}),
        ...(request.planMode == null ? {} : { planMode: request.planMode }),
        ...(request.thinkingLevel == null
          ? {}
          : { thinkingLevel: request.thinkingLevel }),
        ...(modelConfigForTab == null
          ? {}
          : { modelConfig: modelConfigForTab }),
        // A model always persists with the provider that owns it. Writing
        // `model` alone left the tab's previous `providerType` in place, and
        // that pair is not harmless: this turn derives its provider from the
        // request model and runs correctly, but the NEXT send reloads both
        // fields through `buildExistingTabDispatchOptions`, where an explicit
        // `providerType` outranks the model's own — dispatching, say, a Claude
        // model through Codex.
        ...(request.model == null
          ? {}
          : {
              model: request.model,
              providerType:
                request.providerType ?? getProviderForModel(request.model),
            }),
        ...(request.providerType == null
          ? {}
          : { providerType: request.providerType }),
        ...(executionHarness ? { executionHarness } : {}),
        // A queued send never writes its plugins over the chat's: one
        // removed while it was sending stays removed (CAN-8630).
        ...(request.pluginSelections == null ||
        options.queueDispatch?.dequeued === true
          ? {}
          : { pluginSelections: request.pluginSelections }),
        ...(interfaceMode == null ? {} : { interfaceMode }),
        ...(request.selectedRepoId == null
          ? {}
          : { selectedRepoId: request.selectedRepoId }),
      }
    : {
        id: chatId,
        title: explicitTitle ?? firstLineTitle(request.text),
        ...(explicitTitle ? { customTitle: explicitTitle } : {}),
        automaticTitleState: explicitTitle ? 'closed' : 'pending',
        createdAt,
        messages: [
          ...(automationInfoMessage ? [automationInfoMessage] : []),
          userMessage,
        ],
        kind: 'chat',
        ...newChatPluginDefaultsStamp(request.projectId),
        ...(request.planMode == null ? {} : { planMode: request.planMode }),
        approvalMode,
        ...(request.thinkingLevel == null
          ? {}
          : { thinkingLevel: request.thinkingLevel }),
        ...(modelConfigForTab == null
          ? {}
          : { modelConfig: modelConfigForTab }),
        // Same rule as the existing-tab branch: a model persists with the
        // provider that owns it. A fresh tab has no prior provider to
        // contradict, so this is uniformity rather than a fix — but stating
        // the invariant in only one branch invites the next reader to treat
        // the omission as deliberate.
        ...(request.model == null
          ? {}
          : {
              model: request.model,
              providerType:
                request.providerType ?? getProviderForModel(request.model),
            }),
        ...(request.providerType == null
          ? {}
          : { providerType: request.providerType }),
        ...(executionHarness ? { executionHarness } : {}),
        ...(request.pluginSelections == null
          ? {}
          : { pluginSelections: request.pluginSelections }),
        ...(interfaceMode == null ? {} : { interfaceMode }),
        ...(request.selectedRepoId == null
          ? {}
          : { selectedRepoId: request.selectedRepoId }),
      };
  if (options.executionContext !== undefined)
    selectedTab.executionContext = options.executionContext;
  if (clearStaleTabModel || switchesProvider) {
    if (request.model == null) delete selectedTab.model;
    if (modelConfigForTab == null) delete selectedTab.modelConfig;
    if (request.thinkingLevel == null) delete selectedTab.thinkingLevel;
  }
  if (switchesProvider) {
    if (interfaceMode == null) delete selectedTab.interfaceMode;
    delete selectedTab.claudeTerminal;
  }
  // Harness and provider switches both invalidate captured session state. A
  // provider can change without changing harness (for example Codex to an
  // Ollama model served through the Codex harness), but its session id and
  // reconstruction metadata are still provider-owned.
  if (
    switchesProvider &&
    existingTab &&
    existingProviderType !== undefined &&
    requestedProviderType !== undefined
  ) {
    // Parked, never deleted: switching back can resume it (CAN-6445).
    // This send drops the caller's session id below, so it only parks.
    applyProviderSwitchToSession(
      existingTab,
      selectedTab,
      existingProviderType,
      requestedProviderType,
      { resume: false },
    );
  } else if (switchesHarness || clearStaleUnroutableTabModel) {
    delete selectedTab.sdkSessionId;
    delete selectedTab.claudeForkSessionOnNextSend;
    delete selectedTab.codexReconstructionSeedId;
    delete selectedTab.globalInstructionsSnapshot;
  }
  if (startsNewTrackedChat) {
    delete selectedTab.newChatStartedWatcherPending;
    selectedTab.newChatStartedWatcherFiredAt = new Date(now).toISOString();
  }
  const usageLimitBannerBeforeDispatch =
    capturePersistedUsageLimitBannerSnapshot(selectedTab);
  // Shared by every immediate dispatch branch, including App Advisor, so its
  // post-dispatch cleanup cannot erase a record written by a turn that
  // immediately re-hits the usage limit.
  const dispatchStartedAt = Date.now();
  const nextTabs = existingTab
    ? tabsFile.tabs.map((tab) => (tab.id === chatId ? selectedTab : tab))
    : [...tabsFile.tabs, selectedTab];
  // Live callers pass the option; a queued send restored after a restart
  // carries it on the durable request instead.
  const preserveActiveTab =
    options.preserveActiveTab === true ||
    ('preserveActiveTab' in request && request.preserveActiveTab === true);
  // Holds no copy of the chat's approval settings: a queued send reads them
  // again when it dispatches.
  const queuedRequest: ChatSendMessageRequest = {
    ...request,
    ...(preserveActiveTab ? { preserveActiveTab: true } : {}),
    chatId,
    userMessageId,
    ...(executionHarness ? { executionHarness } : {}),
  };
  if (queuedRequest.agentSenderProvenance && !existingTab) {
    await getChatStateService().ensureChatForTrustedSend(
      {
        ...queuedRequest,
        approvalMode,
      },
      canCommit,
      undefined,
      beforeCommit,
    );
  }
  if (!authorizedRemoteControlDispatch) {
    assertChatPairingAuthorized(canCommit);
    beforeCommit?.();
    const { getChatQueueService } = await import('./chat-queue-service');
    remoteControlQueueOptions.set(queuedRequest, options);
    const queue = getChatQueueService();
    if (options.requiredAccountProxyConnectionId !== undefined) {
      await queue.submit(queuedRequest, 'portal', undefined, {
        requiredAccountProxyConnectionId:
          options.requiredAccountProxyConnectionId,
        ...(canCommit ? { canCommit } : {}),
        ...(beforeCommit ? { beforeCommit } : {}),
      });
    } else if (canCommit || beforeCommit) {
      // A queued row keeps the sender's pairing check (CAN-7877) and local
      // source commit guard without marking a local send remote.
      await queue.submit(queuedRequest, 'portal', undefined, {
        ...(canCommit ? { canCommit } : {}),
        ...(beforeCommit ? { beforeCommit } : {}),
      });
    } else {
      await queue.submit(queuedRequest, 'portal');
    }
    return { ok: true, chatId };
  }
  requestAppAdvisorPresentation(appAdvisorSurfaces, 'queued_send');
  // A portal send is the user's own, so the new chat comes forward unless
  // the caller asked to keep the current tab. Chats nobody asked for (hooks,
  // scheduled automations) go through ChatStateService.ensureChatForTrustedSend,
  // which keeps the active tab for them; keep the two rules in step.
  const activeTabId =
    preserveActiveTab &&
    tabsFile.activeTabId &&
    nextTabs.some((tab) => tab.id === tabsFile.activeTabId)
      ? tabsFile.activeTabId
      : chatId;
  assertChatPairingAuthorized(canCommit);
  const deferPortalPromptCommit = Boolean(canCommit && !appAdvisorSurfaces);
  const compatibilityTabs = deferPortalPromptCommit
    ? nextTabs.map((tab) =>
        tab.id === chatId
          ? {
              ...tab,
              messages: existingTab ? existingTab.messages : [],
            }
          : tab,
      )
    : nextTabs;
  const portalUserPromptData = {
    type: 'canopy_user_prompt',
    original_text: request.text,
    canopy_turn_user_message_id: userMessageId,
    ...('resumesInterruptedTurn' in request && request.resumesInterruptedTurn
      ? { canopy_resumes_interrupted_turn: true }
      : {}),
    provider:
      request.providerType ??
      (request.model ? getProviderForModel(request.model) : undefined),
    ...('autoResume' in request && request.autoResume?.resumesUserMessageId
      ? {
          canopy_resumes_user_message_id:
            request.autoResume.resumesUserMessageId,
        }
      : {}),
    canopy_persisted_messages: [userMessage],
  };
  if (deferPortalPromptCommit && options.creditRetryAttemptId === undefined) {
    const alreadyAccepted = await getChatStateService().hasMutation(
      { projectId: request.projectId, worktreeId: request.worktreeId },
      `${chatId}:${userMessageId}:accepted`,
    );
    if (alreadyAccepted) {
      if (canCommit)
        await getChatStateService().repairAcceptedUserPrompt(
          { ...request, chatId, userMessageId },
          portalUserPromptData,
          canCommit,
        );
      return { ok: true, chatId };
    }
  }
  const verifyPrompt = persistentPromptProof(queuedRequest);
  verifyPrompt?.(queuedRequest);
  await turnDispatchTiming.measure('prompt_commit', async () => {
    await getChatStateService().replaceCompatibilityTabs(
      { projectId: request.projectId, worktreeId: request.worktreeId },
      {
        ...tabsFile,
        tabs: compatibilityTabs,
        activeTabId,
      },
      canCommit || beforeCommit || verifyPrompt
        ? {
            beforePublish: (): void => {
              assertChatPairingAuthorized(canCommit);
              beforeCommit?.();
              verifyPrompt?.();
            },
          }
        : undefined,
    );
    if (!deferPortalPromptCommit) {
      await getChatStateService().ingestProviderEvent({
        projectId: request.projectId,
        worktreeId: request.worktreeId,
        chatId,
        data: portalUserPromptData,
        beforePublish:
          verifyPrompt || beforeCommit
            ? (): void => {
                beforeCommit?.();
                verifyPrompt?.();
              }
            : undefined,
        ...(request.providerType ? { providerType: request.providerType } : {}),
        turnUserMessageId: userMessageId,
      });
    }
  });
  invalidateCoworkChatSummary(request.projectId);

  if (appAdvisorSurfaces) {
    const promptEvent = {
      projectId: request.projectId,
      worktreeId: request.worktreeId,
      chatId,
      data: {
        type: 'canopy_user_prompt',
        original_text: request.text,
        canopy_turn_user_message_id: userMessageId,
        provider:
          request.providerType ??
          (request.model ? getProviderForModel(request.model) : undefined),
        canopy_persisted_messages: [
          ...(automationInfoMessage ? [automationInfoMessage] : []),
          userMessage,
        ],
      },
    };
    sendToWindow(
      appAdvisorSurfaces.getMainWindow(),
      IPC_CHANNELS.chatEvent,
      promptEvent,
    );
    sendToWindow(
      appAdvisorSurfaces.getAppAdvisorWindow(),
      IPC_CHANNELS.chatEvent,
      promptEvent,
    );
    // Defer the heavyweight App Advisor provider/tool runtime for ordinary
    // worktree sends; the static relative path is bundled into Electron main.
    const { dispatchAppAdvisorChatMessage: dispatchAdvisor } =
      await import('../app-advisor/chat-service');
    const dispatchAppAdvisorChatMessage = (
      ...args: Parameters<typeof dispatchAdvisor>
    ): ReturnType<typeof dispatchAdvisor> =>
      trustedAgentRequest
        ? withAgentSenderAuthority(
            trustedAgentRequest,
            () => dispatchAdvisor(...args),
            revalidateAgentSenderRequest,
          )
        : dispatchAdvisor(...args);
    // One-shot instructions (an independent fork's handoff) ride this turn
    // and are consumed once it is accepted, as on the worktree path.
    const advisorPendingSystemInstructions = queuedRequest
      .pendingSystemInstructions?.length
      ? queuedRequest.pendingSystemInstructions
      : existingTab?.pendingSystemInstructions;
    await dispatchAppAdvisorChatMessage(
      {
        ...queuedRequest,
        ...(advisorPendingSystemInstructions?.length
          ? { pendingSystemInstructions: advisorPendingSystemInstructions }
          : {}),
        chatId,
        userMessageId,
        assistantMode: 'app-advisor',
        approvalMode,
        sessionApprovalRules,
      },
      {
        getMainWindow: appAdvisorSurfaces.getMainWindow,
        getAppAdvisorWindow: appAdvisorSurfaces.getAppAdvisorWindow,
        toolSurfaces: appAdvisorSurfaces,
        admissionSignal: options.admissionSignal,
        onTurnAccepted: options.onTurnAccepted,
        ...(options.queueDispatch?.authorization
          ? { authorization: options.queueDispatch.authorization }
          : {}),
        ...(beforeCommit ? { beforeCommit } : {}),
      },
    );
    const acceptedTarget = {
      ...queuedRequest,
      chatId,
      userMessageId,
    };
    const accepted = await commitAcceptedUserPrompt(
      acceptedTarget,
      undefined,
      options.acceptanceReceipt
        ? { commandResult: options.acceptanceReceipt }
        : {},
    ).catch(async (error: unknown) => {
      // The advisor already has the prompt, so the send stands and its Run
      // now receipt still has to be durable, as on the worktree path.
      logMainProcessWarn(
        '[chat-service] Failed to commit accepted App Advisor turn',
        error,
      );
      await recordDeliveredSendReceipt(
        acceptedTarget,
        options.acceptanceReceipt,
      );
      return undefined;
    });
    if (accepted) {
      sendAcceptedUserPrompt(
        appAdvisorSurfaces.getMainWindow,
        acceptedTarget,
        accepted.data,
      );
      sendAcceptedUserPrompt(
        appAdvisorSurfaces.getAppAdvisorWindow,
        acceptedTarget,
        accepted.data,
      );
    }
    if (advisorPendingSystemInstructions?.length) {
      await consumeHandedOffInstructions({
        workspaceId: request.projectId,
        worktreeId: request.worktreeId,
        chatId,
        instructionIds: advisorPendingSystemInstructions.map(
          (instruction) => instruction.id,
        ),
      });
    }
    await clearUsageLimitedChat(
      {
        projectId: request.projectId,
        worktreeId: request.worktreeId,
        chatId,
      },
      { onlyIfDetectedBefore: dispatchStartedAt },
    );
    return { ok: true, chatId };
  }

  const { dispatchWorktreeChatTurn: dispatchTurn } =
    await import('../lib/worktree-chat-turn');
  const dispatchWorktreeChatTurn = (
    turn: DispatchWorktreeChatTurnOptions<ProviderEventIngestResult>,
  ): Promise<void> =>
    trustedAgentRequest
      ? withAgentSenderAuthority(
          trustedAgentRequest,
          () => dispatchTurn(turn),
          revalidateAgentSenderRequest,
        )
      : dispatchTurn(turn);
  const getWindow = options.getWindow ?? getNullWindow;
  if (!existingTab) {
    // A portal-minted chat exists only in the tabs file at this point. The
    // renderer persists each worktree's chat tabs as a whole file from its
    // in-memory store, so a store that never learns about this tab silently
    // erases it on its next debounced save. Reuse the hook-tab-started
    // insertion path (precedent: rebase-resolution and builtin-gh chats)
    // without activating the tab so the desktop UI doesn't jump mid-use.
    sendToWindow(getWindow(), IPC_CHANNELS.chatHookTabStarted, {
      projectId: request.projectId,
      worktreeId: request.worktreeId,
      chatId,
      tab:
        compatibilityTabs.find((candidate) => candidate.id === chatId) ??
        selectedTab,
      activateTab: false,
    });
  }
  const pendingSystemInstructions =
    'pendingSystemInstructions' in request &&
    request.pendingSystemInstructions?.length
      ? request.pendingSystemInstructions
      : existingTab?.pendingSystemInstructions;
  const acceptedTarget = { ...queuedRequest, chatId, userMessageId };
  const acceptedInstructionIds = pendingSystemInstructions?.map(
    (instruction) => instruction.id,
  );
  const acceptanceFacts: AcceptanceFacts = {
    ...('startsNewTrackedChat' in request && request.startsNewTrackedChat
      ? { claimsChatStart: true }
      : {}),
    ...(options.acceptanceReceipt
      ? { commandResult: options.acceptanceReceipt }
      : {}),
  };
  // A guarded portal send commits its prompt only with `:accepted`.
  let portalTurnHandoffAccepted = false;
  const commitStagedPortalPrompt = async (): Promise<void> => {
    let acceptedData: ReturnType<typeof acceptedUserPromptData> | undefined;
    if (deferPortalPromptCommit) {
      await getChatStateService().commitAutomationStartBanner(queuedRequest);
      ({ data: acceptedData } = await commitAcceptedUserPrompt(
        acceptedTarget,
        acceptedInstructionIds,
        { ...acceptanceFacts, stagedPrompt: portalUserPromptData },
      ));
    }
    sendToWindow(getWindow(), IPC_CHANNELS.chatEvent, {
      projectId: request.projectId,
      worktreeId: request.worktreeId,
      chatId,
      data: {
        type: 'canopy_user_prompt',
        original_text: request.text,
        canopy_turn_user_message_id: userMessageId,
        provider:
          request.providerType ??
          (request.model ? getProviderForModel(request.model) : undefined),
        canopy_persisted_messages: [userMessage],
      },
    });
    if (acceptedData)
      sendAcceptedUserPrompt(getWindow, acceptedTarget, acceptedData);
    if (startsNewTrackedChat) {
      await notifyCanonicalChatStarted(
        {
          projectId: request.projectId,
          worktreeId: request.worktreeId,
          chatId,
        },
        userMessageId,
        selectedTab.newChatStartedWatcherFiredAt ?? createdAt,
      ).catch(() => undefined);
    }
  };
  if (!deferPortalPromptCommit) await commitStagedPortalPrompt();
  const commitPortalAcceptance = retryableAcceptance(
    deferPortalPromptCommit
      ? commitStagedPortalPrompt
      : (): Promise<void> =>
          emitAcceptedUserPrompt(
            getWindow,
            acceptedTarget,
            acceptedInstructionIds,
            acceptanceFacts,
          ),
  );
  const requestWithPendingSystemInstructions = {
    ...request,
    ...(pendingSystemInstructions?.length ? { pendingSystemInstructions } : {}),
  };
  let turnRequest = requestWithPendingSystemInstructions;
  if ('startsNewTrackedChat' in turnRequest) {
    const { startsNewTrackedChat, ...requestWithoutStartsNewTrackedChat } =
      turnRequest;
    void startsNewTrackedChat;
    turnRequest = requestWithoutStartsNewTrackedChat;
  }
  let forkSessionPersistence = Promise.resolve();
  let persistForkSession: (() => Promise<void>) | undefined;
  const acceptanceCleanupTasks: Promise<void>[] = [];
  // Captured before the dispatch so the clear at the end of this function can
  // tell the entry this send is resuming apart from a NEW one the dispatched
  // turn records by immediately re-hitting the usage limit.
  try {
    await dispatchWorktreeChatTurn({
      ...turnRequest,
      ...(options.queueDispatch?.authorization
        ? { authorization: options.queueDispatch.authorization }
        : {}),
      ...(canCommit ? { canCommit } : {}),
      admissionSignal: options.admissionSignal,
      requiredAccountProxyConnectionId:
        options.requiredAccountProxyConnectionId,
      countsTowardSkillUsage:
        !('hiddenContext' in request && request.hiddenContext) &&
        (getRequestInitiationSource(request) === 'user' ||
          getRequestInitiationSource(request) === 'portal'),
      // The tab as persisted for this turn: an automation may have just
      // re-captured its context above.
      ...(selectedTab.executionContext !== undefined
        ? { executionContext: selectedTab.executionContext }
        : {}),
      modelConfig,
      chatId,
      userMessageId,
      planMode: request.planMode ?? false,
      approvalMode,
      sessionApprovalRules,
      initiationSource: getRequestInitiationSource(request) ?? 'portal',
      getWindow,
      turnDispatchTiming,
      providerEventSequenceNamespace: options.creditRetryAttemptId,
      onBeforeChatEvent: async (event) => {
        if (portalTurnHandoffAccepted) {
          await commitPortalAcceptance().catch((error: unknown) => {
            logMainProcessWarn(
              '[chat-service] Failed to commit portal acceptance before provider event',
              error,
            );
          });
        }
        // The provider that ran wins: lane selection may substitute one.
        const providerType = event.providerType ?? request.providerType;
        const outcome =
          await getChatStateService().ingestProviderEventWithResult({
            projectId: event.projectId,
            worktreeId: event.worktreeId,
            chatId: event.chatId,
            data: event.data,
            mutationId: `${chatId}:${userMessageId}:provider:${event.sequenceNamespace}:${event.sequence}`,
            ...(providerType ? { providerType } : {}),
            ...(event.turnUserMessageId
              ? { turnUserMessageId: event.turnUserMessageId }
              : {}),
            ...(event.onCommitQueued
              ? { onCommitQueued: event.onCommitQueued }
              : {}),
          });
        return normalizeProviderEventIngestResult(outcome);
      },
      onTurnAccepted: () => {
        portalTurnHandoffAccepted = true;
        options.onTurnAccepted?.();
        const acceptedPromptTask = commitPortalAcceptance().catch(
          async (error: unknown) => {
            logMainProcessWarn(
              '[chat-service] Failed to commit accepted turn state',
              error,
            );
            // The send was handed off, so its Run now receipt stays durable
            // even when the acceptance write failed.
            if (acceptanceFacts.commandResult)
              await getChatStateService()
                .recordCommandReceipt(
                  acceptedTarget,
                  acceptanceFacts.commandResult,
                )
                .catch(() => undefined);
          },
        );
        acceptanceCleanupTasks.push(acceptedPromptTask);
        const cleanupTask = clearPersistedUsageLimitBanner({
          projectId: request.projectId,
          worktreeId: request.worktreeId,
          chatId,
          expectedBannerState: usageLimitBannerBeforeDispatch,
        }).catch((error: unknown) => {
          logMainProcessWarn(
            '[chat-service] Failed to clear accepted turn recovery banner',
            {
              projectId: request.projectId,
              worktreeId: request.worktreeId,
              chatId,
              error,
            },
          );
        });
        acceptanceCleanupTasks.push(cleanupTask);
        if (pendingSystemInstructions?.length) {
          acceptanceCleanupTasks.push(
            consumeHandedOffInstructions({
              workspaceId: request.projectId,
              worktreeId: request.worktreeId,
              chatId,
              instructionIds: pendingSystemInstructions.map(
                (instruction) => instruction.id,
              ),
            }),
          );
        }
      },
      onChatEvent: (event) => {
        const forkSessionId = claudeForkSessionIdFromInit(event.data);
        if (forkSessionId)
          persistForkSession = retryableAcceptance(async () => {
            const consumed = await consumePersistedClaudeForkSessionMarker({
              workspaceId: request.projectId,
              worktreeId: request.worktreeId,
              chatId,
              sessionId: forkSessionId,
            });
            if (consumed) invalidateCoworkChatSummary(request.projectId);
          });
        // A failed save is tried again at each later event of this turn, and
        // never fails the send: the provider has the prompt (CAN-9973).
        const persist = persistForkSession;
        if (persist)
          forkSessionPersistence = persist().then(
            () => {
              if (persistForkSession === persist)
                persistForkSession = undefined;
            },
            (error: unknown) => {
              logMainProcessWarn(
                '[chat-service] Failed to save a forked chat session',
                error,
              );
            },
          );
        if (event.isTerminalEvent && isCoworkWorkspace(request.projectId)) {
          void forkSessionPersistence.then(() =>
            invalidateCoworkChatSummary(request.projectId),
          );
        }
      },
    });
    await Promise.all(acceptanceCleanupTasks);
    await forkSessionPersistence;
  } catch (error: unknown) {
    await Promise.allSettled(acceptanceCleanupTasks);
    if (isCoworkWorkspace(request.projectId)) {
      await forkSessionPersistence;
      invalidateCoworkChatSummary(request.projectId);
    }
    throw error;
  }
  await clearUsageLimitedChat(
    {
      projectId: request.projectId,
      worktreeId: request.worktreeId,
      chatId,
    },
    { onlyIfDetectedBefore: dispatchStartedAt },
  );
  return { ok: true, chatId };
}

export async function cancelWorktreeChat(
  request: ChatCancelRequest,
  captured?: ChatTurnStopContext,
): Promise<{ ok: true }> {
  validateId(request.projectId, 'projectId');
  validateId(request.worktreeId, 'worktreeId');
  validateId(request.chatId, 'chatId');
  const stopContext = captured ?? captureChatTurnStop(request);
  cancelTransientRetryForChat(request, 'stop');
  const { cancelChatTurn } = await import('../lib/chat-turn-cancel');
  const { preparationsCancelled } = await cancelChatTurn(
    request,
    'stop',
    stopContext,
  );
  // Without a native fence, a still-current Stop cancels the chat's preparing
  // sends. As the composer and standalone Stops do, release the queue's Stop
  // hold on them with an untagged terminal; a stale Stop leaves a newer send's
  // ownership alone. cancelChatTurn releases an idle native fence's own.
  if (stopContext.fence === undefined && preparationsCancelled) {
    const { getChatQueueService } = await import('./chat-queue-service');
    getChatQueueService().onTurnTerminal(request, 'cancelled');
  }
  return { ok: true };
}

/**
 * Cancel only the turn identified by its user-message id: the provider turn
 * canonical turn state names (D14), or a queued turn not yet started.
 */
export async function cancelWorktreeChatTurn(
  request: ChatCancelRequest & { turnId: string },
  /**
   * `runningTurnOnly`: stop only the turn running now, the first message
   * waiting for Git setup included; a message still in the queue answers
   * `turn_not_active` and the queue is left as it is (CAN-7854). Ending the
   * running turn lets the queue move on as when the turn ends by itself: the
   * next message was accepted while its sender was authorized. Checking the
   * sender's pairing again when a queued message is released belongs to
   * CAN-7877, with the queue's other writes and dispatches.
   */
  options: { runningTurnOnly?: boolean } = {},
): Promise<{ ok: true; outcome: 'stop_requested' | 'turn_not_active' }> {
  validateId(request.projectId, 'projectId');
  validateId(request.worktreeId, 'worktreeId');
  validateId(request.chatId, 'chatId');
  validateId(request.turnId, 'turnId');
  if (isCoworkWorkspace(request.projectId)) {
    throw new Error('Standalone and Cowork chats are not worktree targets.');
  }
  const { buildSessionKey, cancelActiveChatTurn, requestChatTurnCancel } =
    await import('../agent-runs/turn-stop-client');
  const { getChatQueueService } = await import('./chat-queue-service');
  const key = buildSessionKey(
    request.projectId,
    request.worktreeId,
    request.chatId,
  );
  const target = {
    projectId: request.projectId,
    worktreeId: request.worktreeId,
    chatId: request.chatId,
  };
  const queue = getChatQueueService();
  // Synchronous until the withdrawal below, so no turn starts in between.
  if (cancelActiveChatTurn(key, request.turnId)) {
    return { ok: true, outcome: 'stop_requested' };
  }
  if (queue.runningTurnUserMessageId(target) === request.turnId) {
    // A first send waiting for Git setup has no provider turn to stop. As the
    // window's Stop does, cancel just this send, which ends its turn and never
    // reaches a provider. Release the queue it holds only once that end is
    // saved; until then setup completion releases it, as before.
    const waiting = await getChatStateService().cancelSendAwaitingWorktreeSetup(
      { ...target, userMessageId: request.turnId },
    );
    if (waiting === 'not_waiting') {
      // Claimed by the queue but not yet marked active by its provider: stop
      // it the moment it is, by its own identity, never another turn.
      requestChatTurnCancel(key, request.turnId);
    } else if (
      waiting === 'ended' &&
      queue.runningTurnUserMessageId(target) === request.turnId
    ) {
      queue.onTurnTerminal(target, 'cancelled', request.turnId);
    }
    return { ok: true, outcome: 'stop_requested' };
  }
  if (
    options.runningTurnOnly === true ||
    !queue.holdsUserMessage(target, request.turnId)
  ) {
    return { ok: true, outcome: 'turn_not_active' };
  }
  // A turn still waiting in the queue has not started; withdrawing it stops it
  // for good.
  const withdrawn = await queue.withdrawQueuedUserMessage(
    target,
    request.turnId,
  );
  if (withdrawn !== 'applied') {
    // The queue was busy, or it moved the message on meanwhile: stop the turn
    // as soon as it starts, so the stop is never reported without applying.
    requestChatTurnCancel(key, request.turnId);
  }
  return { ok: true, outcome: 'stop_requested' };
}

async function readCodexPersistentModels(): Promise<ReadonlySet<string>> {
  const catalog = await readCodexSpeedCatalog();
  return new Set(
    catalog.models
      .filter((row) => row.reasoningEfforts?.includes('persistent'))
      .map((row) => row.model),
  );
}

/** Predict from the canonical chat tab, not a destination-wide billing route. */
export async function predictChatPersistentRoute(
  target: { projectId: string; worktreeId: string; chatId: string },
  tab: PersistedChatTab,
  persistentModels?: ReadonlySet<string>,
): Promise<CodexSpeedRouteFacts | undefined> {
  if (
    tab.providerType !== 'codex' ||
    !tab.model ||
    tab.modelSelectionMode === 'auto' ||
    resolveChatMessagingRoute()() === 'daemon'
  )
    return undefined;
  const model = resolveModelAlias(tab.model);
  const models = persistentModels ?? (await readCodexPersistentModels());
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
  // CAN-9908: on a daemon-owned build the scope and its live facts come
  // from core-daemon; main only renders them.
  const { tabsFile, daemon } = isChatStateConstructionAdmitted()
    ? {
        tabsFile: await remoteControlChatTabsCache.read(
          input.workspaceId,
          input.worktreeId,
        ),
        daemon: undefined,
      }
    : await readSessionChatScope(input.workspaceId, input.worktreeId);
  const chatTabs = tabsFile.tabs.filter(
    (tab) => (tab.kind ?? 'chat') === 'chat',
  );
  const { resolveCatalogAgentDefaultModel } =
    await import('../agents/agent-default-model');
  const agentDefaultModel = await resolveCatalogAgentDefaultModel(
    input.workspaceId,
  );
  const scheduledMessageContext = await getScheduledMessageSummaryContext();
  const codexPersistentModels =
    input.includePersistent &&
    resolveChatMessagingRoute()() !== 'daemon' &&
    chatTabs.some((tab) => tab.providerType === 'codex')
      ? await readCodexPersistentModels()
      : undefined;
  return mapWithConcurrency(chatTabs, 4, async (tab, index) => {
    const owner = await resolveAiCreditsScopeOwner({
      kind: 'work',
      projectId: input.workspaceId,
      worktreeId: input.worktreeId,
      chatId: tab.id,
    });
    const summary = chatSummaryEntity({
      workspaceId: input.workspaceId,
      worktreeId: input.worktreeId,
      tab,
      active: tab.id === tabsFile.activeTabId,
      // Already filtered to chat tabs, so the array index IS the chat-tab order.
      order: index,
      // File-backed snapshots and re-projections must carry an explicit []
      // when no questions remain so the portal can clear stale cards.
      pendingQuestions: tabsFile.pendingQuestions ?? [],
      surface: 'worktree',
      ...scheduledMessageContext,
      ...(daemon ? { daemon } : {}),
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
        persistentRoute:
          codexPersistentModels &&
          (await predictChatPersistentRoute(
            {
              projectId: input.workspaceId,
              worktreeId: input.worktreeId,
              chatId: tab.id,
            },
            tab,
            codexPersistentModels,
          )),
        agentDefaultModel,
      }),
      // A daemon-served tab carries no transcript preview for main to read.
      lastMessageRole: daemon
        ? chatLastMessageRole(tab)
        : await readChatLastMessageRole(
            input.workspaceId,
            input.worktreeId,
            tab,
          ),
    };
  });
}
