import { recordedTurnOutcome } from '@canopy/core-runtime/node/chat/reply-wait';
import {
  checkWindowSend,
  pendingWindowMessage,
} from '../canopy-runtime/window-send-admission';
import {
  codexPersistentPromptText,
  isCodexPersistentComposerPrompt,
} from '@canopy/protocol/remote-control';
import {
  admitCodexPersistentPrompt,
  persistentPromptProof,
  refreshPersistentPromptEvidence,
} from '../model-routing/codex-persistent-prompt';
import {
  assertPersistentSelection,
  PersistentSettingsRefusal,
  preparePersistentSettings,
} from '../model-routing/codex-persistent-settings';
import { isCodexPersistentSendRoute } from '../lib/codex-persistent-route';
import {
  hasPersistentEffort,
  LegacyEffortRefusal,
  LEGACY_PERSISTENT_EFFORT_REFUSAL,
} from '../remote-control/host/persistent-effort-compatibility';
import '../lib/chat-storage-host-ports';
import { chatCloseReplay, captureCloseSession } from '../lib/chat-close-replay';
import { outsideW5LockFreeStep } from '@canopy/core-runtime/node/w5/repository-locks';
import { getSessionTurnSettings } from '@canopy/core-runtime/node/agent/session';
import {
  WorkflowSettingsPublicationConflictError,
  workflowSettingsPublishGuard,
} from '../pipeline-editor/workflow-settings-commit';
import { setChatScopeSealedStorageProvider } from '../lib/chat-scope-file-codec';
import {
  isReadOnlyWorkflowArchiveScope,
  isRetiredScopeRefusedCommand,
  isTurnStartingCommand,
  retiredChatScopeReason,
} from '../lib/retired-chat-scope-guard';
import { getWorkflowSealedStorage } from '../pipeline-editor/workflow-sealed-storage';
import {
  assertWorkflowChatScopeAccess,
  isWorkflowChatScope,
  isWorkflowScopeVisibleNow,
  selectedWorkflowSelectionRevisionNow,
  WorkflowChatScopeAccessError,
} from '../pipeline-editor/workflow-scope-access';
import { keepRemoteSeedFields } from '../lib/remote-seed-tab-fields';
import {
  type CopiedChatFiles,
  stripPendingBind,
} from '../lib/remote-turn-pending-bind';
import type { CapturedTranscriptPreview } from '../lib/chat-transcript-log';
import {
  REMOTE_QUESTION_ANSWER_REFUSAL,
  remoteQuestionAnswerRefused,
} from '../chat-questions/remote-answers';
import {
  isQuestionForOtherOwner,
  OTHER_QUESTION_OWNER_MESSAGE,
} from '../chat-questions/question-owner';
import { isCodeReviewTargetRetiringSync } from '../lib/code-review-registry';
import { planRemoteAnswer, remoteAnswerTurn } from '../lib/remote-turn-input';
import { noteCodeReviewNamespaceEffect } from '../lib/code-review-storage-admission';
import {
  revokeClosedChatSecrets,
  revokeClosedChatSecretsDurably,
  revokeScopeChatSecrets,
} from '../agent-secrets/lifecycle';
import { TrackedPlanImplementationInputSchema } from '@canopy/protocol/remote-control/shell';
import type {
  ChildStreamCompatibilityPageRequest,
  ChildStreamCompatibilityPageReply,
} from '@canopy/desktop-shared/node/agent/delegation/record-reader-contract';
import type { DelegationRegistryOperations } from '../lib/chat-delta-journal/delegation-registry-api';
import {
  applyProviderSwitchToSession,
  resetSessionForHarnessChange,
} from './chat-provider-sessions';
import { reduceChatSetModelTab } from '@canopy/core-runtime/node/chat/state/lib/chat-set-model-reducer';
import { sessionRestartInfoMessage } from '@canopy/core-runtime/node/chat/state/services/session-restart-info-message';
import { assertUntrustedChatInput } from '../agent-messaging/untrusted-input';
import { automationDispatchRequestFields } from '../agent-messaging/automation-dispatch';
import { isAutomationSend } from '../canopy-runtime/agent-chat-send-attempt';
import {
  isTransientRetryStateEventData,
  TRANSIENT_RETRY_STATE_EVENT_TYPE,
  type ChatTransientRetryRuntime,
} from '@canopy/desktop-shared/types';
import {
  revalidateAgentSenderRequest,
  parseAgentSenderProvenance,
  agentSendTargetReadiness,
  isAgentSenderContextError,
  workflowSteerPendingError,
  AgentSenderContextError,
  changesAuthority,
} from '../agent-messaging/sender-context';
import { chatCommandFingerprint } from '../canopy-runtime/chat-command-key-fingerprints';
import {
  chatScopeWritesUnservedError,
  createChatScopeRoute,
  type ChatScopeRoute,
} from '../canopy-runtime/daemon-chat-scope-route';
import { withLegacyChatMessageCommand } from '../canopy-runtime/core-chat-message-command-adapter';
import { retainedTerminalAgentInput } from '../agent-messaging/terminal-input';
import {
  applyTrustedEventMetadata,
  archiveTurnFence,
  shouldResumeAutoArchivedChat,
} from '@canopy/desktop-shared/node/lib/chat-trusted-event-metadata';
import { inputSettingsKey } from '@canopy/desktop-shared/chat-input-delivery';
import { isMcpActivationMessage } from './mcp-activation-message';
import { isPlanProposal } from '@canopy/desktop-shared/plan-review';
import {
  hasChatContinuationSession,
  resolveChatModelChangeKeptHarness,
  supportsChatHarnessChoice,
  isNativeOpenCodeSelection,
} from '@canopy/desktop-shared/lib/chat-model-selection';
import type {
  ChatPlanReviewApproval,
  ChatSteeringCapabilities,
} from '@canopy/protocol/remote-control/shell';
import {
  DELEGATION_TRANSCRIPT_CHAT_LOG,
  DELEGATION_TRANSCRIPT_CHAT_STREAM,
  isAgentDelegationTranscript,
  type AgentDelegationTranscriptItem,
} from '@canopy/protocol/delegation';
import type { DelegationRun } from '../lib/chat-delegation-log';
import { persistedDelegationSnapshot } from '@canopy/agent-transcript';
import { validateQuestionControlAnswers } from '@canopy/protocol/remote-control/shell';
import type { ChatTurnLifecycleEvent } from '@canopy/protocol/canopy-core';
import {
  setTurnLifecycleEndedLookup,
  setTurnLifecycleSink,
  chatCloseBlockReason,
  closeDelegationScope,
  needsDelegationScopeClose,
  destroySession,
  getActiveChatIds,
  getSession,
  markChatSessionIdle,
} from '@canopy/core-runtime/node/agent/session';
import {
  bindChatTurnOwnership,
  getChatTurnOwnership,
} from './chat-turn-ownership';
import {
  ChatTurnStateHandoff,
  isBackgroundTurnState,
  type ChatTurnStateChange,
  type ChatTurnStateCommit,
  type ChatTurnStateScope,
  type ChatTurnStopStage,
} from './chat-turn-state-handoff';
export type {
  ChatTurnStateChange,
  ChatTurnStateCommit,
  ChatTurnStateScope,
} from './chat-turn-state-handoff';
import { CANOPY_INJECTED_TOOL_REGISTRY } from '@canopy/execution-engine/lib/canopy-injected-tools';
import {
  hasTrustedVisualToolUse,
  type VisualToolTarget,
} from './visual-tool-identity';
import { publishForeignChatActivity } from './foreign-activity-sources';
import { requestDesktopSessionSnapshotInvalidation } from './desktop-session-snapshot-invalidation';
import type { ChatTurnStopIdentity } from '../lib/chat-turn-cancel';
import { validOrdinaryContinuation } from '@canopy/desktop-shared/chat-input-delivery';
import {
  recordDelegationSnapshot,
  recordProviderEventApplied,
  recordProviderEventIngested,
} from '@canopy/desktop-shared/node/work-counters';
import type {
  ChatStateV2Backend as ChatStateV2BackendType,
  ChatStorageImportOptions,
} from './chat-state-v2-backend';
import type {
  TranscriptTarget,
  TranscriptStreamDescriptor,
} from '@canopy/protocol/canopy-core';
import type { ChatStorageV2 } from '../lib/chat-storage-v2';
import { randomUUID } from 'node:crypto';
import { isE2eBuild } from '../lib/e2e-gate';
import { isChatFormat4PromotionEnabled } from './chat-format4-promotion-flag';
import { isChatFormat4SweepEnabled } from './chat-format4-sweep-flag';
import { recordChatFormat4Outcome } from './chat-format4-telemetry';
import { recordChatStorageFailure } from './chat-storage-failure-telemetry';
import { startChatFormat4Sweep } from './chat-format4-sweep';
import { installChatScopeResidencyE2eHook } from './chat-scope-residency-e2e';
import { BACKGROUND_WORK_CHAT_REFUSAL } from '@canopy/core-runtime/node/agent/session';
import { AsyncLocalStorage } from 'node:async_hooks';
import {
  hasPendingInputWork,
  isInputLedger,
  queueCopiesTakenByClaims,
} from './chat-input-delivery-state';
import type { InputRow } from './chat-input-delivery-state';
import { reopenAsyncQuestionMutations } from './async-question-reopen';
import {
  returnedPromptRevision,
  ReturnedPromptMarks,
  returnedPromptsOf,
  returnPrompts,
  withReturnedPrompts,
} from './returned-prompts';
import {
  activeTabCloseSuccessor,
  isEditableChatTab,
} from '@canopy/agent-transcript/lib/tab-close-successor';
import {
  withCommittedToolVisuals,
  type ToolOccurrenceAdmission,
  type ProviderEventIngestResult,
  type CommittedChatTurnCancellation,
  type ProviderEventIngestOutcome,
} from './provider-event-admission';
import { setTranscriptModelResolver } from '@canopy/agent-transcript';
import {
  hydrateChatTurnState,
  initialChatTurnState,
  serializeChatTurnState,
} from '@canopy/agent-transcript/turn';
import type {
  ChatTurnRecord,
  PersistedChatTurnState,
} from '@canopy/agent-transcript/turn';
import {
  assertChatPairingAuthorized,
  CHAT_ANSWER_AUTHORIZATION_REVOKED_MESSAGE,
  CHAT_ANSWER_WAIT_CLOSED_MESSAGE,
  CHAT_SEND_AUTHORIZATION_REVOKED_MESSAGE,
  ChatSendAuthorizationRevokedError,
  ChatSendCommitRefusedError,
  type ChatPairingCheck,
  type ChatSendBeforeCommitCheck,
} from './chat-dispatch-authorization';
import type {
  ChatTranscriptPageRequest,
  ChatTranscriptContentRequest,
  ChatTranscriptBlocksRequest,
  ChatTranscriptBlocksPage,
  ChatTranscriptSearchRequest,
  ChatTranscriptSearchResult,
  ChatToolOutputRequest,
  ChatToolOutputResponse,
  ChatVisualReadRequest,
  ChatVisualReadResponse,
  AgentModelConfig,
  ApprovalMode,
  ArchivedChatEntry,
  ArchivedChatsFile,
  ChatCommand,
  ChatCommandEnvelope,
  ChatCommandExecutionOptions,
  ChatCommandResult,
  ChatCoreMutation,
  ChatQueueOrigin,
  ChatQueueEditRequest,
  ChatRuntimeState,
  ChatSendAdmittedApproval,
  ChatSendMessageRequest,
  ChatSendTurnOverride,
  ChatStateChangedEvent,
  ChatStateCommandPort,
  ChatStateSnapshot,
  ChatTabMetadataPatch,
  ChatTabPluginSelections,
  ChatTabsFile,
  McpQuestionAnswer,
  ModelHarness,
  PersistedChatMessage,
  PersistedCommandReceipt,
  RemoteControlChatSendIdentity,
  RemoteControlChatSendReceiptProbe,
  PersistedHostQueuedMessage,
  PersistedChatTab,
  PersistedPendingQuestion,
  PendingSystemInstruction,
} from '@canopy/desktop-shared/types';
import { type AgentSentInfo } from '@canopy/protocol/remote-control/shell/external-agent-sender';
import { buildUserMessage, textDigest } from './chat-user-prompt-record';
import { readMetadataOfRecord } from '@canopy/desktop-shared/node/delegation/record-v3';
import type {
  TranscriptDescriptor,
  TranscriptPage,
} from '@canopy/agent-transcript/transcript-storage';
import type { PersistedVisualReference } from '@canopy/agent-transcript/types';
import {
  ChatStateV2Repository,
  type TranscriptPreviewOptions,
  type TranscriptPreviewRead,
} from './chat-state-v2-repository';
import { applyMutation, applySettingsPatch } from './chat-state-reducer';
import { markerRevisionOf, raiseMarker } from './chat-markers';
import { resolveFreshPinHarness } from '../models/fresh-pin-harness';
import {
  CANOPY_ACCEPTED_CLAIMS_CHAT_START_FIELD,
  CANOPY_ACCEPTED_STAGED_PROMPT_FIELD,
  CANOPY_USER_PROMPT_ACCEPTED_EVENT_TYPE,
  CODE_REVIEW_CHAT_PROJECT_ID,
  FAIL_CLOSED_APPROVAL_MODE,
  getEffectiveModelContextWindow,
  getExecutionHarnessForModel,
  getModelContextWindow,
  getModelDisplayName,
  getProviderForModel,
  isPipelineEditorTurnTarget,
  isSetAutoArchiveRequestedEventData,
  isTerminalBackedInterfaceMode,
  normalizeAgentModelConfig,
  PIPELINE_EDITOR_PROJECT_ID,
  PIPELINE_EDITOR_WORKTREE_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  resolveKnownModel,
  resolveModelAlias,
  resolveRuntimeModel,
} from '@canopy/desktop-shared/types';
import { type PrimaryChatProtectedOperation } from '@canopy/protocol/chat-targets';
import {
  createPersistedChatTab,
  createPersistedFileTab,
  mergePersistedMessagesById,
} from '@canopy/desktop-shared/persisted-chat-state';
import {
  claudeTerminalTurnStates,
  isTerminalBackedClaudeTab,
  isTerminalDrivenChat,
  persistedTabProvider,
  resolveTerminalDrivenChat,
} from '../lib/terminal-driven-chat';
import { getEffectiveClaudeChatInterfaceMode } from '../lib/claude-tui-chats';
import { newChatPluginDefaultsStamp } from '@canopy/desktop-shared/lib/effective-plugin-selections';
import { withSavedRemoteSelectionFields } from '@canopy/desktop-shared/lib/chat-plugin-selections-merge';
import {
  autoMovesStartingChat,
  chatTabHasStarted,
  remoteAutoTurnOnRefusal,
  REMOTE_READ_ONLY_CHAT_REFUSAL,
  remoteModesRefusal,
  remotePlanApprovalRefusal,
} from '../lib/remote-chat-settings';
import { normalizePluginSelections } from '@canopy/execution-engine/lib/plugin-selections-normalization';
import { formatAskUserAnswers } from '@canopy/desktop-shared/lib/ask-user-answers';
import { resolveClaudeForkResume } from '@canopy/agent-transcript/lib/claude-fork-resume';
import {
  canonicalizeAgentModelConfig,
  isCodexSpeed,
} from '@canopy/execution-engine/lib/codex-speed';
import {
  clearAskUserRequestCancellation,
  forgetPendingRequest,
  isAskUserRequestCancelled,
  isOrphanedSecretRequest,
  isPendingRequestClosed,
  isPendingRequestOpen,
  rejectRequest,
  resolveRequest,
} from '../mcp/pending-requests';
import { toArchivedChatSummary } from '../lib/chat-archives';
import {
  isClaudeChildFrame,
  isCodexSubagentFollowupEvent,
  isCodexSubagentTerminalEvent,
  isRootAgentContinuationEvent,
  isPlanHandoffResult,
  isRootTerminalChatEventData,
  isTerminalChatEventData,
  isUserAbortResult,
} from '@canopy/desktop-shared/node/lib/chat-turn-audit';
import {
  chatStateChangedEventFromCommit,
  projectChatRuntime,
} from '@canopy/core-runtime/node/chat/state/services/chat-event-projection';
import { sameChatStateValue } from '@canopy/core-runtime/node/chat/state/lib/same-chat-state-value';
import {
  projectReceiptRuntime,
  reduceProviderEvent,
  type ProviderEventInput,
  type ProviderEventTurnPort,
} from '@canopy/core-runtime/node/chat/state/services/provider-event-reducer';
import {
  ensureChatTabsRequiredDurability,
  notifyChatTabsMaterialized,
  type ChatTabsWriteDelta,
} from '../lib/chat-tabs';
import { isPersistedChatTab } from '../lib/chat-tabs-reader';
import { validateId } from '../lib/validation';
import { assertWritableScope } from '../lib/read-only-scope';
import {
  buildPersistedTurnSettlement,
  settlePersistedInterruptedMessages,
} from '../lib/persisted-chat-settle';
import { resolveTurnSuccession } from '../lib/chat-turn-succession';
import { turnMessages } from '../lib/chat-turn-messages';
import { recordedTurnEnd } from '../lib/chat-turn-ends';
import { isUserTurnBoundary } from '@canopy/agent-transcript/lib/turn-boundary';
import {
  hasShutdownRecordForTurn,
  recordInterruptedChats,
} from '../lib/usage-limited-chats-registry';
import {
  installChatTranscriptRewriteDiagnosticSink,
  installChatTranscriptRewriteRateDiagnosticSink,
} from './chat-transcript-rewrite-diagnostics';
import { chatEventDroppedDiagnostic } from '../lib/chat-event-drop-diagnostics';
import { isRealWorkspaceTarget } from '@canopy/desktop-shared/node/lib/chat-targets';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { browserHandoffs } from '../browser/browser-handoffs';
import {
  forgetPresentationChat,
  presentationChatKey,
} from '@canopy/desktop-shared/node/lib/presentation-state';
import { withWorkspaceTargetRuntimeStartReservation } from '../lib/workspace-target-exclusion';
import { classifyProviderRunEvent } from '@canopy/desktop-shared/node/lib/provider-run-reconciliation';
import type { SessionDiagnosticRecord } from '../observability/service';
import {
  startChatWaitOperation,
  type ChatWaitOperation,
} from '../observability/chat-wait-diagnostics';
import type {
  AdhocCopyRemoval,
  ChatReadSelection,
  TranscriptConsumeOptions,
} from './chat-state-v2-backend';
import type { CanonicalChatState } from './chat-state-reducer';
import {
  autoArchiveOwnerPatch,
  createChatTurnHandoffCommits,
  type ChatTurnHandoffCommits,
} from '@canopy/core-runtime/node/chat/state/services/chat-turn-handoff-commit';
import {
  cancelledTurnEnd,
  provisionalTurnIds,
  recordUnacceptedTurnEnd,
  recordUnacceptedTurnEnds,
  unacceptedTurnMutationId,
  unsentPromptErrorRow,
  type UnacceptedTurnEnd,
} from '@canopy/core-runtime/node/chat/state/services/chat-unaccepted-turn-ends';
import { ChatScopeDeletingError } from './chat-scope-lifecycle';
import {
  chatSendAdmissionCheck,
  type ChatSendAdmissionCheck,
  type ChatSendAdmissionTab,
} from './chat-send-admission';
import { getApprovalSettingsRevision } from '../approvals/rule-revisions';
import {
  claimWorktreeGitSetup,
  type WorktreeGitSetupOutcome,
} from '../lib/worktree-git-setup';
import {
  beginChatTurnPreparation,
  cancelChatTurnPreparations,
  type PendingChatTurnPreparation,
} from '../lib/chat-turn-preparation';
import { buildAutomationInfoMessage } from './automation-info-message';
import {
  ChatStateRevisionConflictError,
  type ChatMutationOptions,
  type ChatScopeKey,
  type ChatStateCommit,
  type ChatStateStorageDiagnostic,
} from './chat-state-contracts';
import type {
  ChatQueueEntryGuard,
  ChatQueuePersistenceMutation,
  ChatQueuePersistenceWrite,
} from './chat-queue-service';
import {
  classifyError,
  readErrorClassification,
} from '@canopy/protocol/app-errors/classification';
import { remoteEditRefused } from './remote-edit-refusal';
import {
  type StageVisualDocument,
  type VisualStagingSidecar,
  type VisualStagingTarget,
} from '@canopy/core-runtime/node/chat/storage/chat-visual-contracts';
import {
  assertChatStateConstructionAllowed,
  chatStateConstructionRefusal,
  isChatStateConstructionAdmitted,
} from './chat-state-construction-gate';
import { MAIN_MAY_HOST_CHATS } from '@canopy/desktop-shared/node/agent-host-route/main-chat-hosting';
import {
  countTurns,
  createProviderEventRuntime,
  eventMutationId,
  hasPlaceholderChatTitle,
  initialChatTitle,
  isFreshArchivedStart,
  isNativeVisualToolResultEvent,
  isSamePersistedValue,
  retiresSupersededPlanExit,
  settleTurnEnds,
  UNFINISHED_RUNTIME_STATUSES,
  visualResolverForEvent,
} from '@canopy/core-runtime/node/chat/state/services/provider-event-helpers';
export {
  createShowVisualToolKeyResolver,
  isNativeVisualToolResultEvent,
  preserveProviderVisualReferences,
} from '@canopy/core-runtime/node/chat/state/services/provider-event-helpers';

setTranscriptModelResolver({
  resolveModelAlias,
  resolveKnownModel,
  resolveRuntimeModel,
  getModelDisplayName,
  getModelContextWindow: (model, aiCreditsRouted) =>
    aiCreditsRouted
      ? getEffectiveModelContextWindow(model, true)
      : getModelContextWindow(model),
});

const { runtimeForEvent, canFollowSettledProviderTurn } =
  createProviderEventRuntime({
    CANOPY_USER_PROMPT_ACCEPTED_EVENT_TYPE,
    isClaudeChildFrame,
    isCodexSubagentFollowupEvent,
    isCodexSubagentTerminalEvent,
    isPlanHandoffResult,
    isRootAgentContinuationEvent,
    isRootTerminalChatEventData,
    isSetAutoArchiveRequestedEventData,
    isUserAbortResult,
  });

export type ChatTurnOutcome = 'pending' | 'completed' | 'failed' | 'cancelled';

export type { ProviderEventIngestOutcome } from './provider-event-admission';

export type { ProviderEventIngestResult } from './provider-event-admission';

export type { ProviderEventInput };

type ChatStateRepositoryPort = Pick<
  ChatStateV2Repository,
  keyof ChatStateV2Repository
>;

interface PlanReviewApprovalRecordRequest extends ChatScopeKey {
  chatId: string;
  planId: string;
  revisionNumber: number;
  approvedAt: string;
}

function proposalChatKey(
  scope: { readonly projectId: string; readonly worktreeId: string },
  chatId: string,
): string {
  return `${scope.projectId}/${scope.worktreeId}/${chatId}`;
}

function retireSupersededPlanExitMutations(
  tab: PersistedChatTab | undefined,
): ChatCoreMutation[] {
  if (!tab || !retiresSupersededPlanExit(tab)) return [];
  return [
    {
      type: 'tab.metadata_patched',
      tabId: tab.id,
      patch: {
        pendingPlanExit: null,
        pendingPlanExitRequestId: null,
      },
    },
  ];
}

function matchesOpenCodePlanReview(
  tab: PersistedChatTab | undefined,
  runtime: ChatRuntimeState | undefined,
  approval: ChatPlanReviewApproval,
): boolean {
  return (
    tab !== undefined &&
    tab.kind !== 'file' &&
    tab.readOnly !== true &&
    tab.planMode === true &&
    tab.trackedPlanSource === 'opencode' &&
    tab.pendingPlanExitRequestId === approval.requestId &&
    tab.pendingPlanExit?.source === 'opencode' &&
    tab.trackedPlanId === approval.planId &&
    tab.latestRevisionNumber === approval.revisionNumber &&
    tab.trackedPlanReviewStatus === 'pending' &&
    persistedTabProvider(tab) === 'opencode' &&
    runtime?.activeTurn === undefined &&
    (runtime?.queuedMessageIds.length ?? 0) === 0 &&
    (runtime === undefined ||
      ![
        'queued',
        'starting',
        'streaming',
        'awaiting_input',
        'completing',
      ].includes(runtime.status))
  );
}

export interface ChatStateServiceOptions {
  withPlanReviewRevision?: <T>(
    request: PlanReviewApprovalRecordRequest,
    commit: () => Promise<T>,
  ) => Promise<{ accepted: false } | { accepted: true; result: T }>;
  withPlanImplementationRevision?: <T>(
    request: PlanReviewApprovalRecordRequest,
    commit: (
      source: NonNullable<PersistedChatTab['trackedPlanSource']>,
    ) => Promise<T>,
  ) => Promise<{ accepted: false } | { accepted: true; result: T }>;
  planHasProposalRequest?: (
    request: ChatScopeKey & { planId: string; proposalRequestId: string },
  ) => Promise<boolean>;
  planFileInstruction?: (
    request: ChatScopeKey & { planId: string; canWrite: () => boolean },
  ) => Promise<PendingSystemInstruction | null>;
  planLatestRevision?: (
    request: ChatScopeKey & { planId: string },
  ) => Promise<number | undefined>;
  planCreatedOutsideChats?: (
    request: ChatScopeKey & { planId: string },
  ) => Promise<boolean>;
  approvePlanReview?: (
    request: PlanReviewApprovalRecordRequest,
  ) => Promise<boolean>;
  repository?: ChatStateRepositoryPort;
  scopeRoute?: ChatScopeRoute;
  revokeScopeSecrets?: (scope: ChatScopeKey) => Promise<void>;
  now?: () => number;
  createId?: () => string;
  dispatch?: (
    request: ChatSendMessageRequest,
    origin: ChatQueueOrigin,
  ) => Promise<void>;
  submit?: (
    request: ChatSendMessageRequest,
    origin: ChatQueueOrigin,
    beforeImmediateDispatch: (options: {
      cancelledBeforeDispatch: boolean;
      startsTurn: boolean;
    }) => Promise<void>,
    canCommit?: ChatPairingCheck,
    beforeCommit?: ChatSendBeforeCommitCheck,
  ) => Promise<void>;
  authorizeSend?: (
    target: ChatScopeKey & {
      tab: PersistedChatTab;
      allowTrustedTerminal?: boolean;
    },
  ) => Promise<void>;
  awaitWorktreeSetup?: (
    scope: ChatScopeKey,
  ) => Promise<WorktreeGitSetupOutcome> | undefined;
  notifyTurnTerminal?: (event: ChatTurnTerminalNotice) => Promise<void>;
  worktreeSetupQueue?: ChatWorktreeSetupQueue;
  resolveSendModel?: (
    target: ChatScopeKey & { chatId?: string; executionHarness?: ModelHarness },
    stored: string | undefined,
    requested: string | undefined,
  ) => Promise<string | undefined>;
  cleanupSession?: (target: ChatScopeKey & { chatId: string }) => Promise<void>;
  chatCloseBlockReason?: (
    projectId: string,
    worktreeId: string,
    chatId: string,
  ) => 'delegates' | 'background' | null;
  schedule?: (
    callback: () => void,
    delayMs: number,
  ) => ReturnType<typeof setTimeout>;
  recordDiagnostic?: (record: SessionDiagnosticRecord) => void;
  claudeToolNames?: ReadonlySet<string>;
  codexToolNames?: ReadonlySet<string>;
  cursorToolUse?: (target: VisualToolTarget, toolUseId: string) => boolean;
}

export interface ChatHostRuntimeRecovery {
  tabs: PersistedChatTab[];
  runtimeByChatId: Record<string, ChatRuntimeState>;
}

export interface TrustedChatCommandExecutionOptions extends ChatCommandExecutionOptions {
  agentSent?: AgentSentInfo;
  answeredByPerson?: true;
  staleQuestionSettlement?: true;
  secretRequestSettlement?: true;
}

interface ScopeActivityLease {
  lifecycleKey: string;
  active: boolean;
}

function withCardOnlyDelegation(input: ProviderEventInput): ProviderEventInput {
  const data = input.data;
  if (
    !isRecord(data) ||
    data.type !== 'canopy_delegation' ||
    !isAgentDelegationTranscript(data.delegation) ||
    data.delegation.transcriptStore !== DELEGATION_TRANSCRIPT_CHAT_LOG
  )
    return input;
  return {
    ...input,
    data: {
      ...data,
      delegation: {
        ...data.delegation,
        snapshot: persistedDelegationSnapshot(data.delegation.snapshot),
        transcriptMode: 'patch',
        transcript: [],
      },
    },
  };
}

type ArchiveChatBackend = Pick<
  ChatStateV2BackendType,
  | 'page'
  | 'toolOutput'
  | 'visual'
  | 'readDelegationItems'
  | 'content'
  | 'blocks'
  | 'search'
>;
type ChatCloseBlockReason = 'delegates' | 'background' | 'terminal' | null;
type ChatCloseBlockReasonChecker = (
  projectId: string,
  worktreeId: string,
  chatId: string,
) => ChatCloseBlockReason;

const ARCHIVE_BACKEND_CACHE_LIMIT = 16;
const EMPTY_SHOW_VISUAL_TOOL_NAMES: ReadonlySet<string> = new Set();

type CreateChatTabCommand = Extract<ChatCommand, { type: 'chat.create_tab' }>;

function canonicalModelConfig(
  config: AgentModelConfig | undefined,
): AgentModelConfig | undefined {
  const normalized = normalizeAgentModelConfig(config, 'chat');
  return normalized ? canonicalizeAgentModelConfig(normalized) : undefined;
}

function canonicalModelConfigField(
  config: AgentModelConfig | undefined,
): Pick<PersistedChatTab, 'modelConfig'> {
  const modelConfig = canonicalModelConfig(config);
  return modelConfig ? { modelConfig } : {};
}

const REMOTE_PLAN_LINK_REFUSAL =
  "Another computer can't change this chat's plan proposal or link it to a plan this chat didn't propose.";

const REMOTE_SESSION_REFUSAL =
  "Another computer can't change which provider session this chat resumes.";

const REMOTE_INSTRUCTIONS_REFUSAL =
  "Another computer can't change this chat's system instructions.";

const REMOTE_SNAPSHOT_REFUSAL =
  "Another computer can't change the instructions this chat's session started with.";

const REMOTE_UNGUARDED_PLAN_REFUSAL =
  'Approve or dismiss this plan on the computer that runs it.';

const PLAN_SOURCES_OUTSIDE_CHATS: ReadonlySet<string> = new Set([
  'imported',
  'detected',
  'pipeline',
]);

const REMOTE_OTHER_PLAN_REFUSAL =
  'Another computer can implement only the plan this chat tracks.';

function persistedChatTabFromCreateCommand(
  command: CreateChatTabCommand,
  createdAt: string,
  projectId: string,
  remoteCaller = false,
): PersistedChatTab {
  if (command.seedTab) assertUntrustedChatInput(command.seedTab);
  if (
    command.seedTab &&
    command.seedTab.id === command.tabId &&
    isPersistedChatTab(command.seedTab)
  ) {
    const seed = structuredClone(command.seedTab);
    const seedModelConfig = canonicalModelConfig(seed.modelConfig);
    if (seedModelConfig) seed.modelConfig = seedModelConfig;
    else delete seed.modelConfig;
    if (!isCodexSpeed(seed.retainedCodexSpeed)) delete seed.retainedCodexSpeed;
    delete seed.approvalMode;
    delete seed.sessionApprovalRules;
    delete seed.kind;
    delete seed.filePath;
    delete seed.fileViewMode;
    delete seed.fileDiffContext;
    delete seed.role;
    if (remoteCaller) {
      keepRemoteSeedFields(seed);
      if (seed.messages.length > 0)
        logMainProcessWarn('[chat-state] Dropped a remote seed transcript', {
          messages: seed.messages.length,
        });
      seed.messages = [];
    }
    return {
      ...seed,
      id: command.tabId,
      createdAt,
      ...(command.approvalMode ? { approvalMode: command.approvalMode } : {}),
    };
  }
  return {
    ...createPersistedChatTab({
      id: command.tabId,
      createdAt,
      ...(command.title ? { title: command.title } : {}),
      ...(command.providerType ? { providerType: command.providerType } : {}),
      ...(command.model ? { model: command.model } : {}),
      ...(command.defaultStampModel
        ? { defaultStampModel: command.defaultStampModel }
        : {}),
      ...canonicalModelConfigField(command.modelConfig),
      ...(command.planMode ? { planMode: true } : {}),
      ...(command.proposalMode ? { proposalMode: command.proposalMode } : {}),
      ...(typeof command.deferredToolsAllowed === 'boolean'
        ? { deferredToolsAllowed: command.deferredToolsAllowed }
        : {}),
      ...(command.interfaceMode
        ? { interfaceMode: command.interfaceMode }
        : {}),
      ...(command.selectedRepoId
        ? { selectedRepoId: command.selectedRepoId }
        : {}),
    }),
    ...(command.approvalMode ? { approvalMode: command.approvalMode } : {}),
    ...(command.pluginSelections
      ? { pluginSelections: command.pluginSelections }
      : {}),
    ...newChatPluginDefaultsStamp(projectId),
    ...(command.aiCreditsRouting
      ? { aiCreditsRouting: command.aiCreditsRouting }
      : {}),
    ...(typeof command.subscriptionBillingOverride === 'boolean'
      ? {
          subscriptionBillingOverride: command.subscriptionBillingOverride,
        }
      : {}),
  };
}

function withoutPersistedTabRole(tab: PersistedChatTab): PersistedChatTab {
  const { role: _role, ...roleFreeTab } = tab;
  void _role;
  return roleFreeTab;
}

interface ChatScopeFiles {
  readonly tabsFile: ChatTabsFile;
  readonly archivesFile: ArchivedChatsFile;
}

function scopeTracksPlan(state: ChatScopeFiles, planId: string): boolean {
  return [
    ...state.tabsFile.tabs,
    ...state.archivesFile.archived.map(({ tab }) => tab),
  ].some(({ trackedPlanId }) => trackedPlanId === planId);
}

export function chatTabsBecomingFiles(
  current: readonly PersistedChatTab[],
  incoming: readonly PersistedChatTab[],
): string[] {
  const currentKinds = new Map(
    current.map((tab) => [tab.id, tab.kind ?? 'chat']),
  );
  return incoming
    .filter((tab) => tab.kind === 'file' && currentKinds.get(tab.id) === 'chat')
    .map((tab) => tab.id);
}

export function preservePersistedPrimaryRole(
  incoming: PersistedChatTab,
  existing: PersistedChatTab | undefined,
): PersistedChatTab {
  const roleFreeTab = withoutPersistedTabRole(incoming);
  return existing?.role === 'primary'
    ? { ...roleFreeTab, role: 'primary' }
    : roleFreeTab;
}

function initiatedOnAcceptance(
  request: Pick<
    ChatSendMessageRequest,
    'chatId' | 'userMessageId' | 'automationDispatch'
  >,
  acceptedAt: string,
): Pick<ChatMutationOptions, 'initiated'> {
  const initiated = request.automationDispatch?.initiated;
  if (!initiated) return {};
  return {
    initiated: {
      type: 'chat.initiated',
      chatId: request.chatId,
      userMessageId: request.userMessageId,
      origin: initiated.origin,
      presentation: initiated.presentation,
      acceptedAt,
    },
  };
}

type TransientRetryLiveness = (target: {
  projectId: string;
  worktreeId: string;
  chatId: string;
}) => boolean;

let transientRetryLiveness: TransientRetryLiveness = () => false;

export function setTransientRetryLiveness(
  liveness: TransientRetryLiveness | null,
): void {
  transientRetryLiveness = liveness ?? ((): boolean => false);
}

function sameTransientRetry(
  stored: ChatTransientRetryRuntime | undefined,
  next: ChatTransientRetryRuntime | null,
): boolean {
  if (stored === undefined || next === null)
    return stored === undefined && next === null;
  return (
    stored.provider === next.provider &&
    stored.active === next.active &&
    stored.attempt === next.attempt &&
    stored.maxAttempts === next.maxAttempts &&
    stored.nextRetryAt === next.nextRetryAt &&
    stored.exhausted === next.exhausted
  );
}

function initialTitleChatKey(scope: ChatScopeKey, chatId: string): string {
  return JSON.stringify([scope.projectId, scope.worktreeId, chatId]);
}

export function isInitialChatTitleEligible(tab: {
  customTitle?: string | null;
  description?: string | null;
  title?: string | null;
  automaticTitleState?: 'pending' | 'closed';
  kind?: 'chat' | 'file';
  readOnly?: boolean;
}): boolean {
  return (
    tab.kind !== 'file' &&
    tab.readOnly !== true &&
    tab.automaticTitleState !== 'closed' &&
    !tab.customTitle?.trim() &&
    !tab.description?.trim() &&
    (tab.automaticTitleState === 'pending' ||
      hasPlaceholderChatTitle(tab.title ?? ''))
  );
}

function isEditablePersistedChatTab(
  tab: PersistedChatTab | undefined,
): boolean {
  return isEditableChatTab(tab);
}

function rememberedEditableTabAfterClose(
  tabs: PersistedChatTab[],
  activeTabId: string,
  rememberedTabId: string | undefined,
): PersistedChatTab | undefined {
  const activeTab = tabs.find((tab) => tab.id === activeTabId);
  if (isEditablePersistedChatTab(activeTab)) return activeTab;
  const rememberedTab = tabs.find((tab) => tab.id === rememberedTabId);
  if (isEditablePersistedChatTab(rememberedTab)) return rememberedTab;
  return tabs.slice().reverse().find(isEditablePersistedChatTab);
}

function tabWithSendModel(
  tab: PersistedChatTab,
  command: Pick<
    Extract<ChatCommand, { type: 'chat.send_message' }>,
    'model' | 'providerType'
  >,
): PersistedChatTab {
  if (command.model === undefined && command.providerType === undefined) {
    return tab;
  }
  const model = command.model ?? tab.model;
  const providerType =
    command.providerType ?? (model ? getProviderForModel(model) : undefined);
  if (model === tab.model && providerType === tab.providerType) {
    return tab;
  }
  const next = { ...tab, model, providerType };
  const currentHarness =
    tab.executionHarness ??
    (tab.model ? getExecutionHarnessForModel(tab.model) : undefined);
  const targetHarness = model ? getExecutionHarnessForModel(model) : undefined;
  const providerChanged = persistedTabProvider(tab) !== providerType;
  if (providerChanged) {
    delete next.modelConfig;
    delete next.thinkingLevel;
    delete next.codexFastModeEnabled;
    delete next.interfaceMode;
    delete next.executionHarness;
    delete next.executionHarnessExplicitlyChosen;
  } else if (tab.model !== model && hasPersistentEffort(tab)) {
    if (next.modelConfig?.thinkingLevel === 'persistent') {
      const { thinkingLevel: _effort, ...rest } = next.modelConfig;
      void _effort;
      next.modelConfig = rest;
    }
    if (next.thinkingLevel === 'persistent') delete next.thinkingLevel;
  }
  if (providerChanged && providerType !== undefined) {
    applyProviderSwitchToSession(
      tab,
      next,
      persistedTabProvider(tab),
      providerType,
    );
  } else if (
    tab.model !== model &&
    currentHarness !== undefined &&
    targetHarness !== undefined &&
    currentHarness !== targetHarness
  ) {
    resetSessionForHarnessChange(tab, next);
    delete next.executionHarness;
    delete next.executionHarnessExplicitlyChosen;
  }
  if (
    providerType === 'cursor' ||
    targetHarness === 'cursor' ||
    providerType === 'copilot' ||
    providerType === 'antigravity' ||
    targetHarness === 'copilot' ||
    targetHarness === 'antigravity'
  ) {
    delete next.aiCreditsRouting;
    delete next.subscriptionBillingOverride;
    delete next.billingExplicitlyChosen;
  }
  return next;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isHardDeleteChatScope(projectId: string, worktreeId: string): boolean {
  return (
    projectId === PLAN_EXPLORE_CHAT_PROJECT_ID ||
    projectId === CODE_REVIEW_CHAT_PROJECT_ID ||
    (projectId === PIPELINE_EDITOR_PROJECT_ID &&
      worktreeId === PIPELINE_EDITOR_WORKTREE_ID)
  );
}

function chatRuntimeHostKey(scope: ChatScopeKey, chatId: string): string {
  return `${scope.projectId}\u0000${scope.worktreeId}\u0000${chatId}`;
}

const RECONCILE_TURN_COMMIT_STALL_PASSES = 3;

export interface ChatTurnTerminalNotice extends ChatScopeKey {
  chatId: string;
  userMessageId: string;
  outcome: 'cancelled' | 'failed';
  data: Record<string, unknown>;
}

export interface ChatWorktreeSetupQueue {
  hold(
    target: ChatScopeKey & { chatId: string },
    turnUserMessageId?: string,
  ): Promise<void>;
  release(
    target: ChatScopeKey & { chatId: string },
    options?: { firstUserMessageId?: string },
  ): Promise<void>;
  takeHeld(
    target: ChatScopeKey & { chatId: string },
    outcome: 'cancelled' | 'failed',
  ): Promise<readonly ChatSendMessageRequest[]>;
}

type SendMessageCommand = Extract<
  ChatCommandEnvelope['command'],
  { type: 'chat.send_message' }
>;

interface AdmittedHeldDispatch {
  readonly envelope: ChatCommandEnvelope;
  readonly command: SendMessageCommand;
  readonly revision: number;
  readonly admissionCheck: ChatSendAdmissionCheck | undefined;
  readonly legacyCodexEffort?: true;
  readonly persistentModel?: string;
  readonly agentSelection?: {
    request: ChatSendMessageRequest;
    verify: Awaited<ReturnType<typeof preparePersistentSettings>>;
  };
  readonly canCommit?: ChatPairingCheck;
  readonly beforeCommit?: ChatSendBeforeCommitCheck;
}

interface HeldSend {
  readonly key: string;
  readonly scope: ChatScopeKey;
  readonly command: { readonly chatId: string; readonly userMessageId: string };
  readonly timestamp: number;
  readonly dispatch: AdmittedHeldDispatch;
  readonly preparation: PendingChatTurnPreparation | undefined;
  state: 'held' | 'dispatching' | 'settled';
}

interface SetupHold {
  readonly scope: ChatScopeKey;
  readonly chatId: string;
  acquired: Promise<void>;
  owner: HeldSend | undefined;
  installing?: Promise<boolean>;
  outcome?: WorktreeGitSetupOutcome;
}

export class WorktreeSetupEndedError extends Error {
  public readonly outcome: 'cancelled' | 'failed';

  public constructor(outcome: 'cancelled' | 'failed') {
    super(
      outcome === 'failed'
        ? WORKTREE_SETUP_FAILED
        : 'Worktree setup was cancelled.',
    );
    this.name = 'WorktreeSetupEndedError';
    this.outcome = outcome;
  }
}

const WORKTREE_SETUP_FAILED = 'The worktree could not be set up.';

const UNACCEPTED_TURN_END_RETRIES = 8;

function handoffReceiptId(
  chatId: string,
  userMessageId: string,
  textDigest: string,
): string {
  return `${chatId}:${userMessageId}:handed-off:${textDigest}`;
}

function promptTextDigest(message: PersistedChatMessage): string | undefined {
  const texts = message.blocks.flatMap((block) =>
    block.type === 'text' ? [block] : [],
  );
  if (!texts.some((block) => block.textRef)) {
    return textDigest(texts.map((block) => block.text).join(''));
  }
  const reference = texts.length === 1 ? texts[0]?.textRef : undefined;
  return reference?.encoding === 'utf-8' ? reference.sha256 : undefined;
}

interface AdmissionDefaultRead {
  approvalMode: ApprovalMode;
  settingsRevision: number;
}

async function readAdmissionDefault(
  scope: ChatScopeKey,
): Promise<AdmissionDefaultRead> {
  const settingsRevision = getApprovalSettingsRevision();
  const { resolvePersistedApprovalMode } =
    await import('../lib/approval-mode-resolution');
  return {
    approvalMode: await resolvePersistedApprovalMode(
      scope.projectId,
      scope.worktreeId,
    ),
    settingsRevision,
  };
}

function admittedApprovalOf(
  tab: ChatSendAdmissionTab,
  defaultRead: AdmissionDefaultRead | undefined,
): ChatSendAdmittedApproval {
  const defaultMode =
    defaultRead?.settingsRevision === getApprovalSettingsRevision()
      ? defaultRead.approvalMode
      : FAIL_CLOSED_APPROVAL_MODE;
  return {
    approvalMode: tab.approvalMode ?? defaultMode,
    sessionApprovalRules: tab.sessionApprovalRules ?? [],
  };
}

function isSendReplay(
  tab: PersistedChatTab,
  runtime: ChatRuntimeState | undefined,
  command: SendMessageCommand,
): boolean {
  const { userMessageId } = command;
  return (
    (!command.agentSenderProvenance &&
      tab.messages.some(({ id }) => id === userMessageId)) ||
    runtime?.queuedMessages?.some(
      ({ request }) => request.userMessageId === userMessageId,
    ) === true ||
    (isInputLedger(tab.inputDelivery) &&
      tab.inputDelivery.rows.some(
        (row) => row.payload.userMessageId === userMessageId,
      ))
  );
}

function withTurnOverrideTabSettings(
  command: SendMessageCommand,
): SendMessageCommand {
  const override = command.turnOverride;
  if (!override) return command;
  return {
    ...command,
    ...(override.model !== undefined ? { model: override.model } : {}),
    ...(override.providerType !== undefined
      ? { providerType: override.providerType }
      : {}),
    ...(override.modelConfig !== undefined
      ? { modelConfig: override.modelConfig }
      : {}),
    ...(override.planMode !== undefined ? { planMode: override.planMode } : {}),
  };
}

function turnOverrideRequestFields(
  override: ChatSendTurnOverride | undefined,
  canonical: PersistedChatTab,
): Partial<ChatSendMessageRequest> {
  if (!override) return {};
  const sessionApprovalRules = canonical.sessionApprovalRules ?? [];
  return {
    turnOverride: override,
    ...(override.model !== undefined
      ? { model: override.model, modelSelectionMode: undefined }
      : {}),
    ...(override.providerType !== undefined
      ? { providerType: override.providerType }
      : {}),
    ...(override.modelConfig !== undefined
      ? {
          modelConfig:
            override.modelConfig.thinkingLevel === 'persistent'
              ? { ...canonical.modelConfig, ...override.modelConfig }
              : override.modelConfig,
        }
      : {}),
    ...(override.planMode !== undefined ? { planMode: override.planMode } : {}),
    ...(override.executionHarness
      ? { executionHarness: override.executionHarness }
      : {}),
    ...(override.pluginSelections
      ? { pluginSelections: override.pluginSelections }
      : {}),
    ...(override.approvalMode
      ? {
          approvalMode: override.approvalMode,
          sessionApprovalRules,
          admittedApproval: {
            approvalMode: override.approvalMode,
            sessionApprovalRules,
          },
        }
      : {}),
    ...(override.resetRuntime
      ? {
          sdkSessionId: undefined,
          globalInstructionsSnapshot: undefined,
          codexReconstructionSeedId: undefined,
          claudeForkSession: undefined,
          claudeForkResumeAt: undefined,
          claudeForkToolResults: undefined,
          claudeForkStartsFresh: undefined,
        }
      : {}),
  };
}

type QuestionSendSettlement =
  | { kind: 'async'; questionId: string; answers: McpQuestionAnswer[] }
  | {
      kind: 'stale';
      question: PersistedPendingQuestion;
      answers: McpQuestionAnswer[];
    };

type AsyncQuestionSend = Extract<QuestionSendSettlement, { kind: 'async' }>;
type StaleQuestionSend = Extract<QuestionSendSettlement, { kind: 'stale' }>;

function hasDurableQuestionSendOwnership(
  current: Pick<CanonicalChatState, 'tabsFile' | 'runtimeByChatId'>,
  chatId: string,
  userMessageId: string,
): boolean {
  const tab = current.tabsFile.tabs.find(
    (candidate) => candidate.id === chatId,
  );
  const ledger = tab?.inputDelivery;
  if (
    isInputLedger(ledger) &&
    ledger.rows.some(
      (row) =>
        row.id === userMessageId || row.payload.userMessageId === userMessageId,
    )
  )
    return true;
  if (tab?.messages.some((message) => message.id === userMessageId))
    return true;
  const runtime = current.runtimeByChatId[chatId];
  return (
    runtime?.queuedMessageIds.includes(userMessageId) === true ||
    runtime?.queuedMessages?.some(
      (message) =>
        message.request.userMessageId === userMessageId &&
        message.admitting !== true,
    ) === true
  );
}

function persistedBlockingAnswers(
  record: PersistedPendingQuestion,
  answers: readonly McpQuestionAnswer[],
  useStoredText = false,
): McpQuestionAnswer[] {
  return answers.map((answer, index) => {
    const matched =
      typeof answer.questionId === 'string' && answer.questionId.length > 0
        ? record.questions.find(
            (candidate) => candidate.id === answer.questionId,
          )
        : record.questions[index];
    return {
      ...answer,
      ...(matched?.id ? { questionId: matched.id } : {}),
      ...(useStoredText && matched ? { question: matched.question } : {}),
      ...(answer.freeformText && (!matched || matched.secret === true)
        ? { freeformText: '[hidden]' }
        : {}),
    };
  });
}

function admittedSendRequest(
  scope: ChatScopeKey,
  command: SendMessageCommand,
  canonical: PersistedChatTab,
  {
    asyncAnswer,
    legacyCodexEffort,
  }: {
    asyncAnswer?: AsyncQuestionSend;
    legacyCodexEffort?: boolean;
  },
): ChatSendMessageRequest {
  const nativeAutomationTab =
    command.automationDispatch !== undefined &&
    isTerminalBackedInterfaceMode(canonical.interfaceMode) &&
    getEffectiveClaudeChatInterfaceMode(canonical.interfaceMode) === 'canopy';
  const sdkSessionId = nativeAutomationTab ? undefined : canonical.sdkSessionId;
  const interfaceMode = nativeAutomationTab
    ? undefined
    : canonical.interfaceMode;
  const resumePointRequired =
    canonical.forkedFrom?.resumePointRequired === true &&
    sdkSessionId !== undefined &&
    canonical.claudeForkSessionOnNextSend === true;
  const claudeForkResume =
    sdkSessionId && canonical.claudeForkSessionOnNextSend && resumePointRequired
      ? resolveClaudeForkResume(
          canonical.messages,
          canonical.forkedFrom?.atMessageId,
        )
      : undefined;
  const claudeForkResumeAt = claudeForkResume?.resumeAt;
  const safeSdkSessionId =
    sdkSessionId &&
    canonical.claudeForkSessionOnNextSend &&
    resumePointRequired &&
    !claudeForkResumeAt
      ? undefined
      : sdkSessionId;
  const claudeForkStartsFresh =
    Boolean(sdkSessionId) &&
    canonical.claudeForkSessionOnNextSend === true &&
    resumePointRequired &&
    !claudeForkResumeAt;
  return {
    projectId: scope.projectId,
    worktreeId: scope.worktreeId,
    chatId: command.chatId,
    userMessageId: command.userMessageId,
    ...(asyncAnswer
      ? {
          clientUserMessageId: `answer-${asyncAnswer.questionId}`,
          asyncQuestionId: asyncAnswer.questionId,
        }
      : {}),
    ...(command.agentSent ? { agentSent: command.agentSent } : {}),
    ...(legacyCodexEffort ? { legacyCodexEffort: true } : {}),
    ...(command.remoteInput === true ? { remoteInput: true } : {}),
    ...(command.remoteInput === true && command.remoteSenderLabel
      ? { remoteSenderLabel: command.remoteSenderLabel }
      : {}),
    ...(command.agentSenderProvenance
      ? { agentSenderProvenance: command.agentSenderProvenance }
      : {}),
    ...(command.hiddenContext ? { hiddenContext: command.hiddenContext } : {}),
    ...(command.agentSendSetup
      ? { agentSendSetup: command.agentSendSetup }
      : {}),
    text: command.text,
    ...(command.fileReferences
      ? { fileReferences: command.fileReferences }
      : {}),
    ...(command.attachmentPaths
      ? { attachmentPaths: command.attachmentPaths }
      : {}),
    ...(command.attachmentPromptContexts
      ? { attachmentPromptContexts: command.attachmentPromptContexts }
      : {}),
    ...(command.inputMode ? { inputMode: command.inputMode } : {}),
    ...(command.sendWhileRunning !== undefined
      ? { sendWhileRunning: command.sendWhileRunning }
      : {}),
    ...(command.steerTurnId !== undefined
      ? { steerTurnId: command.steerTurnId }
      : {}),
    ...(canonical.executionHarness
      ? { executionHarness: canonical.executionHarness }
      : {}),
    ...(canonical.thinkingLevel
      ? { thinkingLevel: canonical.thinkingLevel }
      : {}),
    ...(canonical.codexFastModeEnabled !== undefined
      ? { codexFastModeEnabled: canonical.codexFastModeEnabled }
      : {}),
    ...(canonical.globalInstructionsSnapshot && !nativeAutomationTab
      ? { globalInstructionsSnapshot: canonical.globalInstructionsSnapshot }
      : {}),
    ...(canonical.providerType ? { providerType: canonical.providerType } : {}),
    ...(canonical.model ? { model: canonical.model } : {}),
    ...((command.modelSelectionMode ?? canonical.modelSelectionMode) === 'auto'
      ? { modelSelectionMode: 'auto' as const }
      : {}),
    ...(canonical.modelConfig ? { modelConfig: canonical.modelConfig } : {}),
    ...(canonical.pluginSelections
      ? { pluginSelections: canonical.pluginSelections }
      : {}),
    ...(typeof canonical.deferredToolsAllowed === 'boolean'
      ? { deferredToolsAllowed: canonical.deferredToolsAllowed }
      : {}),
    ...(command.planReviewApproval
      ? { planMode: false }
      : canonical.planMode
        ? { planMode: true }
        : {}),
    ...(canonical.approvalMode ? { approvalMode: canonical.approvalMode } : {}),
    ...(canonical.sessionApprovalRules
      ? { sessionApprovalRules: canonical.sessionApprovalRules }
      : {}),
    ...(interfaceMode ? { interfaceMode } : {}),
    ...(safeSdkSessionId ? { sdkSessionId: safeSdkSessionId } : {}),
    ...(canonical.codexReconstructionSeedId
      ? { codexReconstructionSeedId: canonical.codexReconstructionSeedId }
      : {}),
    ...(safeSdkSessionId && canonical.claudeForkSessionOnNextSend
      ? {
          claudeForkSession: true,
          ...(claudeForkResumeAt ? { claudeForkResumeAt } : {}),
          ...(claudeForkResume?.toolResults
            ? { claudeForkToolResults: claudeForkResume.toolResults }
            : {}),
        }
      : {}),
    ...(claudeForkStartsFresh ? { claudeForkStartsFresh: true } : {}),
    ...(canonical.selectedRepoId
      ? { selectedRepoId: canonical.selectedRepoId }
      : {}),
    ...(canonical.proposalMode
      ? { codexProposalMode: canonical.proposalMode }
      : {}),
    ...(canonical.aiCreditsRouting
      ? { aiCreditsRouting: canonical.aiCreditsRouting }
      : {}),
    ...(canonical.subscriptionBillingOverride
      ? { subscriptionBillingOverride: true }
      : {}),
    startsNewTrackedChat: true,
    ...(command.quickTurn === true ? { quickTurn: true as const } : {}),
    ...turnOverrideRequestFields(command.turnOverride, canonical),
    ...initiationRequestFields(command),
  };
}

function initiationRequestFields(
  command: SendMessageCommand,
): Partial<ChatSendMessageRequest> {
  return {
    ...automationDispatchRequestFields(command.automationDispatch),
    ...(command.systemInitiation
      ? { initiationSource: command.systemInitiation.initiationSource }
      : {}),
  };
}

function settleRefusedAgentInput(
  tab: PersistedChatTab | undefined,
  userMessageId: string,
  reason: string,
): ChatCoreMutation[] {
  const ledger = tab?.inputDelivery;
  if (
    !tab ||
    !isInputLedger(ledger) ||
    !ledger.rows.some(
      (row) =>
        row.id === userMessageId &&
        row.state === 'queued' &&
        row.payload.agentSenderProvenance !== undefined,
    )
  )
    return [];
  return [
    {
      type: 'tab.metadata_patched',
      tabId: tab.id,
      patch: {
        inputDelivery: {
          ...ledger,
          rows: ledger.rows.map((row) =>
            row.id === userMessageId
              ? {
                  ...row,
                  revision: row.revision + 1,
                  state: 'cancelled' as const,
                  reason,
                }
              : row,
          ),
        },
      },
    },
  ];
}

function tabMetadataPatch(
  tab: PersistedChatTab,
  next: PersistedChatTab,
): ChatTabMetadataPatch | undefined {
  const fixed = ['id', 'messages', 'createdAt', 'kind', 'filePath', 'role'];
  const patch: ChatTabMetadataPatch = {};
  for (const key of new Set([...Object.keys(tab), ...Object.keys(next)])) {
    const before: unknown = Reflect.get(tab, key);
    const after: unknown = Reflect.get(next, key);
    if (sameChatStateValue(before, after)) continue;
    if (fixed.includes(key)) return undefined;
    Reflect.set(patch, key, after === undefined ? null : after);
  }
  return patch;
}

function awaitingSetupKey(
  scope: ChatScopeKey,
  message: { chatId: string; userMessageId: string },
): string {
  return `${chatRuntimeHostKey(scope, message.chatId)}\u0000${message.userMessageId}`;
}

function chatScopeLifecycleKey(scope: ChatScopeKey): string {
  return `${scope.projectId}\u0000${scope.worktreeId}`;
}

function withoutReplacementTab(
  envelope: ChatCommandEnvelope<ChatCommand>,
): ChatCommandEnvelope<ChatCommand> {
  const { command } = envelope;
  if (command.type !== 'chat.close_tab' && command.type !== 'chat.close_tabs')
    return envelope;
  const stripped = { ...command };
  delete stripped.replacementTab;
  delete stripped.replacementTabId;
  return { ...envelope, command: stripped };
}

function commandResult(
  envelope: ChatCommandEnvelope,
  revision: number,
  outcome: ChatCommandResult['outcome'],
  details: Partial<
    Pick<
      ChatCommandResult,
      'reason' | 'entityId' | 'messageId' | 'archivedAt' | 'refusal'
    >
  > = {},
): ChatCommandResult {
  return {
    commandId: envelope.commandId,
    revision,
    outcome,
    ...details,
  };
}

function requiresExpectedRevision(command: ChatCommand): boolean {
  switch (command.type) {
    case 'chat.reorder_tabs':
    case 'chat.close_tab':
    case 'chat.close_tabs':
    case 'chat.archive_tab':
    case 'chat.restore_archive':
    case 'chat.edit_queued_message':
    case 'chat.move_queued_message':
    case 'chat.cancel_queued_message':
    case 'chat.force_queued_message':
    case 'chat.answer_question':
    case 'chat.dismiss_question':
    case 'chat.reset_to_point':
      return true;
    default:
      return false;
  }
}

function createTabRequestFingerprint(
  command: Extract<ChatCommand, { type: 'chat.create_tab' }>,
): string {
  return chatCommandFingerprint('chat.create_tab', {
    tabId: command.tabId,
    ...(command.model !== undefined ? { model: command.model } : {}),
    ...(command.planMode !== undefined ? { planMode: command.planMode } : {}),
    ...(command.pluginSelections !== undefined
      ? { pluginSelections: command.pluginSelections }
      : {}),
  });
}

function settingsCommitGuard(options: TrustedChatCommandExecutionOptions): {
  beforePublish?: () => void;
} {
  const canCommit = options.canCommitSettings;
  return canCommit
    ? {
        beforePublish: (): void => {
          if (!canCommit())
            throw new ChatSendAuthorizationRevokedError(
              'The paired session no longer authorizes this change.',
            );
        },
      }
    : {};
}

function assertAcknowledgementSawMarker(
  tab: PersistedChatTab,
  seen: { readonly marker?: number; readonly transcript?: number },
): void {
  const marker = markerRevisionOf(tab);
  if (seen.marker !== undefined && seen.marker !== marker)
    throw new ChatStateRevisionConflictError(seen.marker, marker);
  const transcript = tab.transcript?.transcriptRevision ?? 0;
  if (seen.transcript !== undefined && seen.transcript !== transcript)
    throw new ChatStateRevisionConflictError(seen.transcript, transcript);
}

function expectedRevisionForCommand(
  envelope: ChatCommandEnvelope,
): number | undefined {
  if (
    envelope.origin === 'portal' &&
    (envelope.command.type === 'chat.mark_read' ||
      (envelope.command.type === 'chat.send_message' &&
        envelope.expectedRevision !== undefined))
  ) {
    return envelope.expectedTabRevision ?? envelope.expectedRevision;
  }
  if (!requiresExpectedRevision(envelope.command)) return undefined;
  return envelope.expectedTabRevision ?? envelope.expectedRevision;
}

function expectedRevisionOption(
  envelope: ChatCommandEnvelope,
): { expectedRevision: number } | Record<string, never> {
  const expectedRevision = expectedRevisionForCommand(envelope);
  return expectedRevision === undefined ? {} : { expectedRevision };
}

function withPersistentPublication(
  guard: { beforePublish?: () => void; preparePublish?: () => Promise<void> },
  verify: (() => void) | undefined,
): typeof guard {
  if (!verify) return guard;
  return {
    ...guard,
    beforePublish: (): void => {
      guard.beforePublish?.();
      verify();
    },
  };
}

function modelChangePublishGuard(options: TrustedChatCommandExecutionOptions): {
  beforePublish?: () => void;
} {
  const settings = settingsCommitGuard(options).beforePublish;
  const create = chatCreationPublishCheck(
    options.canCommitCreate,
    options.beforeCommit,
  );
  if (!settings) return create ? { beforePublish: create } : {};
  if (!create) return { beforePublish: settings };
  return {
    beforePublish: (): void => {
      settings();
      create();
    },
  };
}

function chatCreationPublishCheck(
  canCommitCreate?: () => boolean,
  beforeCommit?: ChatSendBeforeCommitCheck,
): (() => void) | undefined {
  if (!canCommitCreate && !beforeCommit) return undefined;
  return () => {
    if (canCommitCreate && !canCommitCreate())
      throw new ChatSendAuthorizationRevokedError(
        'The paired session no longer authorizes this chat creation.',
      );
    beforeCommit?.();
  };
}

function restoreUserMessage(
  request: ChatSendMessageRequest,
  existingMessage: PersistedChatMessage,
): PersistedChatMessage {
  const restored = buildUserMessage(request, existingMessage.timestamp);
  return {
    ...restored,
    ...(existingMessage.botModeOriginsUnrecorded &&
    restored.botModeOrigins === undefined
      ? { botModeOriginsUnrecorded: true as const }
      : {}),
    ...(existingMessage.handoffPending
      ? { handoffPending: true as const }
      : {}),
  };
}

function removeAdmittingRuntimeEntry(
  runtime: ChatRuntimeState | undefined,
  userMessageId: string,
): ChatRuntimeState | undefined {
  if (!runtime?.queuedMessages) return runtime;
  const queuedMessages = runtime.queuedMessages.filter(
    (message) =>
      message.admitting !== true ||
      message.request.userMessageId !== userMessageId,
  );
  if (queuedMessages.length === runtime.queuedMessages.length) return runtime;
  const {
    queuedMessages: _previousQueuedMessages,
    ...runtimeWithoutQueuedMessages
  } = runtime;
  void _previousQueuedMessages;
  return queuedMessages.length > 0
    ? { ...runtimeWithoutQueuedMessages, queuedMessages }
    : runtimeWithoutQueuedMessages;
}

export function storageSessionDiagnostic(
  diagnostic: ChatStateStorageDiagnostic,
): SessionDiagnosticRecord {
  return {
    version: 1,
    timestamp: diagnostic.occurredAt,
    kind: 'chat_storage_diagnostic',
    sessionKey: `${diagnostic.projectId}/${diagnostic.worktreeId}/`,
    projectId: diagnostic.projectId,
    worktreeId: diagnostic.worktreeId,
    chatId: '',
    providerType: 'unknown',
    chatStorageKind: diagnostic.kind,
    chatStorageAuthority: diagnostic.storageAuthority,
    chatStorageJournalBytes: diagnostic.journalBytes,
    chatStorageRecordBytes: diagnostic.recordBytes,
    chatStorageRecordCount: diagnostic.recordCount,
    chatStorageMaxRecordBytes: diagnostic.maxRecordBytes,
    chatStorageMeanRecordBytes: diagnostic.meanRecordBytes,
    chatStorageCheckpointDurationMs: diagnostic.checkpointDurationMs,
    chatStorageCheckpointAbortCount: diagnostic.checkpointAbortCount,
    ...(diagnostic.journalTailReason
      ? { chatStorageJournalTailReason: diagnostic.journalTailReason }
      : {}),
    ...(diagnostic.maintenanceReason
      ? { chatStorageMaintenanceReason: diagnostic.maintenanceReason }
      : {}),
    ...(diagnostic.journalQuarantineFile
      ? { chatStorageJournalQuarantineFile: diagnostic.journalQuarantineFile }
      : {}),
    ...(diagnostic.revisionGap
      ? {
          chatStorageGapExpectedRevision:
            diagnostic.revisionGap.expectedRevision,
          chatStorageGapFoundRevision: diagnostic.revisionGap.foundRevision,
          chatStorageGapNewestRevision: diagnostic.revisionGap.newestRevision,
          chatStorageGapTabsRevision: diagnostic.revisionGap.tabsRevision,
          chatStorageGapArchiveRevision: diagnostic.revisionGap.archiveRevision,
          chatStorageGapStaleComponent: diagnostic.revisionGap.staleComponent,
          chatStorageGapSkippedMutationCount:
            diagnostic.revisionGap.skippedMutationCount,
        }
      : {}),
  };
}

function readStagedAcceptance(data: Record<string, unknown>):
  | {
      userMessageId: string;
      prompt?: Record<string, unknown>;
      claimsChatStart: boolean;
      defersChatStart: boolean;
      data: Record<string, unknown>;
    }
  | undefined {
  if (
    data.type !== CANOPY_USER_PROMPT_ACCEPTED_EVENT_TYPE ||
    typeof data.canopy_turn_user_message_id !== 'string'
  )
    return undefined;
  const {
    [CANOPY_ACCEPTED_STAGED_PROMPT_FIELD]: prompt,
    [CANOPY_ACCEPTED_CLAIMS_CHAT_START_FIELD]: claimsChatStart,
    ...rest
  } = data;
  return {
    userMessageId: data.canopy_turn_user_message_id,
    ...(isRecord(prompt) &&
    prompt.type === 'canopy_user_prompt' &&
    prompt.canopy_turn_user_message_id === data.canopy_turn_user_message_id
      ? { prompt }
      : {}),
    claimsChatStart: claimsChatStart === true,
    defersChatStart: claimsChatStart === 'defer',
    data: rest,
  };
}

function startsTrackedChat(
  tab: PersistedChatTab,
  userMessageId: string,
): boolean {
  const legacyMarker = tab.newChatStartedWatcherFiredAt !== undefined;
  if (!legacyMarker && tab.newChatStartedWatcherPending === true) return true;
  if ((tab.transcript?.committedMessageCount ?? 0) > tab.messages.length)
    return false;
  const forkPoint =
    legacyMarker && tab.forkedFrom?.atMessageId !== undefined
      ? tab.messages.findIndex(({ id }) => id === tab.forkedFrom?.atMessageId)
      : -1;
  const firstVisibleUser = tab.messages
    .slice(forkPoint + 1)
    .find(
      (message) =>
        message.role === 'user' &&
        message.hidden !== true &&
        message.parentBlockId === undefined &&
        message.parentToolUseId === undefined,
    );
  return firstVisibleUser?.id === userMessageId;
}

function matchesRemoteControlSendReceipt(
  receipt: PersistedCommandReceipt,
  identity: RemoteControlChatSendIdentity,
): boolean {
  return (
    receipt.outcome === 'applied' &&
    receipt.entityId === identity.chatId &&
    receipt.messageId === identity.userMessageId &&
    receipt.portalSend?.chatId === identity.chatId &&
    receipt.portalSend.userMessageId === identity.userMessageId &&
    receipt.portalSend.fingerprint === identity.fingerprint
  );
}

interface PendingChatTabsProjection {
  projectId: string;
  worktreeId: string;
  revision: number;
  data: ChatTabsFile;
  changedTabIds: Set<string>;
  removedTabIds: Set<string>;
  changedTabs: Map<string, PersistedChatTab>;
}

function defaultIdleScopeUnloadOption(): { idleScopeUnloadMs?: number } {
  const e2eMs = isE2eBuild()
    ? Number(process.env.CANOPY_E2E_SCOPE_IDLE_UNLOAD_MS)
    : undefined;
  if (e2eMs !== undefined && Number.isSafeInteger(e2eMs) && e2eMs > 0)
    return { idleScopeUnloadMs: e2eMs };
  return process.env.NODE_ENV === 'test' ? { idleScopeUnloadMs: 0 } : {};
}

type QueueHydrationOptions = { ordinaryOnly?: true; creditRefused?: true };

function withQueuedRevision(
  options: [] | [QueueHydrationOptions],
  revision: number | undefined,
): [] | [QueueHydrationOptions & { revision?: number }] {
  return revision === undefined ? options : [{ ...options[0], revision }];
}

function withRequiredCodexProposal(
  command: SendMessageCommand,
  tab: ChatTabsFile['tabs'][number] | undefined,
): SendMessageCommand {
  return tab !== undefined &&
    tab.kind !== 'file' &&
    tab.planMode === true &&
    tab.trackedPlanSource === 'codex' &&
    tab.hasOutstandingProposal === true &&
    command.codexProposalMode !== 'required'
    ? { ...command, codexProposalMode: 'required' }
    : command;
}

function liveSteeringCapabilities(
  target: ChatScopeKey & { chatId: string },
): ChatSteeringCapabilities | undefined {
  const session = getSession(
    target.projectId,
    target.worktreeId,
    target.chatId,
  );
  return session && !session.isDisposed?.()
    ? session.getSteeringCapabilities?.()
    : undefined;
}

export class ChatStateService implements ChatStateCommandPort {
  public readonly inputDelivery: {
    stop(
      target: ChatScopeKey & { chatId: string },
      operation: () => Promise<void>,
      beforePublish?: () => void,
    ): Promise<void>;
  } = { stop: (_target, operation) => operation() };
  private readonly repository: ChatStateRepositoryPort;
  private readonly scopeRoute: ChatScopeRoute;
  private readonly revokeScopeSecrets: (scope: ChatScopeKey) => Promise<void>;
  private readonly uninstallScopeResidencyHook: () => void;
  private readonly getChatCloseBlockReasonChecker: () => Promise<ChatCloseBlockReasonChecker>;
  private defaultChatCloseBlockReasonChecker:
    | Promise<ChatCloseBlockReasonChecker>
    | undefined;
  private readonly proposalRevisionPending = new Map<string, string>();
  private readonly now: () => number;
  private readonly createId: () => string;
  private readonly dispatch: (
    request: ChatSendMessageRequest,
    origin: ChatQueueOrigin,
    beforeImmediateDispatch: (options: {
      cancelledBeforeDispatch: boolean;
      startsTurn: boolean;
    }) => Promise<void>,
    canCommit?: ChatPairingCheck,
    beforeCommit?: ChatSendBeforeCommitCheck,
  ) => Promise<void>;
  private readonly withPlanReviewRevision: NonNullable<
    ChatStateServiceOptions['withPlanReviewRevision']
  >;
  private readonly withPlanImplementationRevision: NonNullable<
    ChatStateServiceOptions['withPlanImplementationRevision']
  >;
  private readonly planHasProposalRequest: NonNullable<
    ChatStateServiceOptions['planHasProposalRequest']
  >;
  private readonly planCreatedOutsideChats: NonNullable<
    ChatStateServiceOptions['planCreatedOutsideChats']
  >;
  private readonly planFileInstruction: NonNullable<
    ChatStateServiceOptions['planFileInstruction']
  >;
  private readonly planLatestRevision: NonNullable<
    ChatStateServiceOptions['planLatestRevision']
  >;
  private readonly approvePlanReview: (
    request: PlanReviewApprovalRecordRequest,
  ) => Promise<boolean>;
  private readonly authorizeSend: (
    target: ChatScopeKey & {
      tab: PersistedChatTab;
      allowTrustedTerminal?: boolean;
    },
  ) => Promise<void>;
  private readonly awaitWorktreeSetup: (
    scope: ChatScopeKey,
  ) => Promise<WorktreeGitSetupOutcome> | undefined;
  private readonly notifyTurnTerminal: (
    event: ChatTurnTerminalNotice,
  ) => Promise<void>;
  private readonly worktreeSetupQueue: ChatWorktreeSetupQueue;
  private readonly resolveSendModel: NonNullable<
    ChatStateServiceOptions['resolveSendModel']
  >;
  private readonly cleanupSession: (
    target: ChatScopeKey & { chatId: string },
    signal?: AbortSignal,
  ) => Promise<void>;
  private readonly schedule: (
    callback: () => void,
    delayMs: number,
  ) => ReturnType<typeof setTimeout>;
  private readonly reconcileHostRuntime: boolean;
  private readonly returnedPromptMarks = new ReturnedPromptMarks();
  private readonly scopeRuntimeRecoveries = new Map<string, Promise<void>>();
  private readonly settledInitialTitleChats = new Set<string>();
  private readonly recordDiagnostic: (record: SessionDiagnosticRecord) => void;
  private readonly turnHandoff: ChatTurnStateHandoff;
  private readonly reducedRootTerminals = new Map<string, Set<string>>();
  private readonly retainedTerminalTurns = new Map<
    string,
    Map<string, ChatTurnRecord>
  >();
  private readonly providerEventTurnPort: ProviderEventTurnPort = {
    now: () => this.now(),
    receipt: (scope) => this.turnHandoff.getState(scope),
    stageStop: (scope, turnId, endedAt, persisted) =>
      this.turnHandoff.stageStop(scope, turnId, endedAt, persisted),
    stagedSnapshot: (stage) => this.turnHandoff.stagedSnapshot(stage),
    turnRecordsNow: (scope) =>
      this.turnHandoff.snapshotNow(scope)?.turnRecords ?? [],
    retainedTerminalTurns: (scope) =>
      this.retainedTerminalTurns.get(
        JSON.stringify([scope.projectId, scope.worktreeId, scope.chatId]),
      ),
    turnOwnership: (scope) => getChatTurnOwnership().getSnapshot(scope),
    rootTerminalReduced: (scope, turnId) =>
      this.reducedRootTerminals
        .get(JSON.stringify([scope.projectId, scope.worktreeId, scope.chatId]))
        ?.has(turnId) === true,
    classifyProviderRunEvent,
    isRootTerminalChatEventData,
    isSetAutoArchiveRequestedEventData,
    getProviderForModel,
    chatTabHasStarted,
    autoMovesStartingChat,
    applyTrustedEventMetadata,
    shouldResumeAutoArchivedChat,
    runtimeForEvent,
    canFollowSettledProviderTurn,
  };
  private readonly turnHandoffCommits = createChatTurnHandoffCommits({
    repository: () => this.repository,
    turnHandoff: () => this.turnHandoff,
    now: () => this.now(),
    turnOwnership: (scope) => getChatTurnOwnership().getSnapshot(scope),
    warn: (...args) => logMainProcessWarn(...args),
  });
  private readonly persistedBackgroundSnapshotRequests = new Set<string>();
  private readonly claudeToolNames: ReadonlySet<string>;
  private readonly codexToolNames: ReadonlySet<string>;
  private readonly cursorToolUse?: (
    target: VisualToolTarget,
    toolUseId: string,
  ) => boolean;
  private readonly unsubscribeStorageDiagnostics: () => void;
  private readonly listeners = new Set<
    (event: ChatStateChangedEvent) => void
  >();
  private readonly protectedPrimaryAutoArchiveWarnings = new Set<string>();
  private readonly turnStateChangeListeners = new Set<
    (change: ChatTurnStateChange) => void
  >();
  private readonly turnStateCommittedListeners = new Set<
    (commit: ChatTurnStateCommit) => void
  >();
  private readonly pendingQuestionScopes = new Map<
    string,
    ChatScopeKey & { chatId: string }
  >();
  private readonly questionSettlementsInFlight = new Map<
    string,
    Promise<ChatCommandResult>
  >();
  private readonly pendingChatTabsProjections = new Map<
    string,
    PendingChatTabsProjection
  >();
  private readonly latestProjectionCommitRevisionByScope = new Map<
    string,
    number
  >();
  private readonly projectionGenerationByScope = new Map<string, number>();
  private readonly scopesAwaitingProjectionReadmission = new Map<
    string,
    Set<string>
  >();
  private readonly runningChatTabsProjections = new Map<string, number>();
  private readonly activeChatTabsProjections = new Map<
    string,
    { generation: number; projection: PendingChatTabsProjection }
  >();
  private readonly chatTabsProjectionFailures = new Map<string, number>();

  public async getCommandReceipt(request: {
    projectId: string;
    worktreeId: string;
    commandId: string;
  }): Promise<PersistedCommandReceipt | null> {
    return (
      (await this.repository.getReceipt(request, request.commandId)) ?? null
    );
  }

  public async getRemoteControlSendReceipt(request: {
    projectId: string;
    worktreeId: string;
    commandId: string;
    identity: RemoteControlChatSendIdentity;
  }): Promise<RemoteControlChatSendReceiptProbe> {
    validateId(request.projectId, 'projectId');
    validateId(request.worktreeId, 'worktreeId');
    validateId(request.commandId, 'commandId');
    validateId(request.identity.chatId, 'chatId');
    validateId(request.identity.userMessageId, 'userMessageId');
    if (!/^[a-f0-9]{64}$/.test(request.identity.fingerprint))
      return { outcome: 'conflict' };
    const stored = await this.repository.getReceipt(request, request.commandId);
    const receipt =
      (stored?.retryAttempt === undefined ? stored : undefined) ??
      (await this.repository.getRemoteControlSendReceipt(
        request,
        request.identity.userMessageId,
      ));
    if (receipt) {
      return matchesRemoteControlSendReceipt(receipt, request.identity)
        ? { outcome: 'matched', receipt }
        : { outcome: 'conflict' };
    }
    const state = await this.repository.getState(request, {
      chatIds: [request.identity.chatId],
    });
    const existingMessage = state.tabsFile.tabs
      .find((tab) => tab.id === request.identity.chatId)
      ?.messages.some(
        (message) => message.id === request.identity.userMessageId,
      );
    return { outcome: existingMessage ? 'conflict' : 'missing' };
  }
  private readonly dispatchesInFlight = new Map<string, number>();
  private readonly commandAttempts = new WeakMap<ChatCommandEnvelope, number>();

  private mutationKeyOf(envelope: ChatCommandEnvelope): string {
    const attempt = this.commandAttempts.get(envelope) ?? 0;
    return attempt > 0
      ? `${envelope.commandId}:retry-${attempt}`
      : envelope.commandId;
  }
  private readonly reconcileTurnCommitFailures = new Map<string, number>();
  private readonly acceptedSendsInFlight = new Map<
    string,
    Promise<ChatCommandResult>
  >();
  private readonly heldSends = new Map<string, HeldSend>();
  private readonly setupHolds = new Map<string, SetupHold>();
  private readonly unrecordedTurnEnds = new Set<string>();
  private draining = false;
  private readonly commandsInFlight = new Map<
    string,
    Promise<ChatCommandResult>
  >();
  private readonly deletingScopeIds = new Map<string, number>();
  private readonly activeScopeOperations = new Map<string, number>();
  private scopePinProvider: ((scope: ChatScopeKey) => boolean) | undefined;
  private readonly scopeOperationDrainWaiters = new Map<
    string,
    Set<() => void>
  >();
  private readonly scopeActivityLeases = new AsyncLocalStorage<
    readonly ScopeActivityLease[]
  >();
  private readonly archiveBackends = new Map<
    string,
    Promise<ArchiveChatBackend>
  >();

  private childStreamRepository(): ChatStateV2Repository {
    if (!(this.repository instanceof ChatStateV2Repository))
      throw new Error(
        'Child transcript streams require the V2 chat repository',
      );
    return this.repository;
  }

  public constructor(options: ChatStateServiceOptions = {}) {
    if (options.chatCloseBlockReason) {
      const injectedChatCloseBlockReason = options.chatCloseBlockReason;
      this.getChatCloseBlockReasonChecker =
        (): Promise<ChatCloseBlockReasonChecker> =>
          Promise.resolve(injectedChatCloseBlockReason);
    } else {
      this.getChatCloseBlockReasonChecker =
        (): Promise<ChatCloseBlockReasonChecker> => {
          this.defaultChatCloseBlockReasonChecker ??=
            import('../integration/claude-terminal-session-service').then(
              ({
                getClaudeTerminalSessionService,
              }): ChatCloseBlockReasonChecker =>
                (projectId, worktreeId, chatId) =>
                  chatCloseBlockReason(projectId, worktreeId, chatId) ??
                  (getClaudeTerminalSessionService().runningAutomationTurn({
                    projectId,
                    worktreeId,
                    chatId,
                  })
                    ? 'terminal'
                    : null),
            );
          return this.defaultChatCloseBlockReasonChecker;
        };
    }
    this.claudeToolNames =
      options.claudeToolNames ?? EMPTY_SHOW_VISUAL_TOOL_NAMES;
    this.codexToolNames =
      options.codexToolNames ?? EMPTY_SHOW_VISUAL_TOOL_NAMES;
    this.cursorToolUse = options.cursorToolUse;
    this.recordDiagnostic =
      options.recordDiagnostic ??
      ((record): void => {
        void import('../observability/ingest')
          .then(({ getExecutionObservabilityIngest }) => {
            getExecutionObservabilityIngest().recordSessionDiagnostic(record);
          })
          .catch(() => {});
      });
    setChatScopeSealedStorageProvider(getWorkflowSealedStorage);
    this.scopeRoute = options.scopeRoute ?? createChatScopeRoute();
    this.revokeScopeSecrets =
      options.revokeScopeSecrets ?? revokeScopeChatSecrets;
    this.repository =
      options.repository ??
      new ChatStateV2Repository({
        enableFormat4:
          !isE2eBuild() || process.env.CANOPY_E2E_CHAT_FORMAT4 === '1',
        ...(isE2eBuild()
          ? {}
          : {
              format4Promotion: (): boolean => isChatFormat4PromotionEnabled(),
            }),
        deltaJournalIncrementalStreamMetadata:
          !isE2eBuild() || process.env.CANOPY_E2E_CHAT_FORMAT4 === '1',
        delegationReadMetadata: readMetadataOfRecord,
        format4Telemetry: recordChatFormat4Outcome,
        storageFailure: recordChatStorageFailure,
        hasLiveDependency: async (scope): Promise<boolean> => {
          const { getChatQueueService } = await import('./chat-queue-service');
          return (
            getActiveChatIds(scope.projectId, scope.worktreeId).length > 0 ||
            getChatQueueService().getWorktreeSnapshots(
              scope.projectId,
              scope.worktreeId,
            ).length > 0
          );
        },
        ...defaultIdleScopeUnloadOption(),
        hasAdmittedOperation: (scope): boolean =>
          this.activeScopeOperations.has(chatScopeLifecycleKey(scope)),
        isScopePinned: (scope): boolean => {
          try {
            return this.scopePinProvider?.(scope) ?? false;
          } catch {
            return true;
          }
        },
      });
    this.unsubscribeStorageDiagnostics =
      this.repository.subscribeStorageDiagnostics((diagnostic) => {
        this.recordDiagnostic(storageSessionDiagnostic(diagnostic));
      });
    this.uninstallScopeResidencyHook =
      options.repository === undefined &&
      this.repository instanceof ChatStateV2Repository
        ? installChatScopeResidencyE2eHook(this.repository)
        : (): void => undefined;
    if (
      options.repository === undefined &&
      !isE2eBuild() &&
      process.env.NODE_ENV !== 'test'
    )
      startChatFormat4Sweep(
        this.repository,
        isChatFormat4PromotionEnabled,
        isChatFormat4SweepEnabled,
        (scope): boolean =>
          this.deletingScopeIds.has(chatScopeLifecycleKey(scope)),
      );
    this.reconcileHostRuntime = options.repository === undefined;
    this.now = options.now ?? Date.now;
    this.createId = options.createId ?? randomUUID;
    const directDispatch = options.dispatch;
    this.dispatch =
      options.submit ??
      (directDispatch
        ? async (
            request,
            origin,
            beforeImmediateDispatch,
            canCommit,
            beforeCommit,
          ): Promise<void> => {
            assertChatPairingAuthorized(canCommit);
            beforeCommit?.();
            await beforeImmediateDispatch({
              cancelledBeforeDispatch: false,
              startsTurn: true,
            });
            await directDispatch(request, origin);
          }
        : async (
            request,
            origin,
            beforeImmediateDispatch,
            canCommit,
            beforeCommit,
          ): Promise<void> => {
            assertChatPairingAuthorized(canCommit);
            beforeCommit?.();
            const { getChatQueueService } =
              await import('./chat-queue-service');
            await (canCommit || beforeCommit
              ? getChatQueueService().submit(
                  request,
                  origin,
                  beforeImmediateDispatch,
                  {
                    ...(canCommit ? { canCommit } : {}),
                    ...(beforeCommit ? { beforeCommit } : {}),
                  },
                )
              : getChatQueueService().submit(
                  request,
                  origin,
                  beforeImmediateDispatch,
                ));
          });
    this.awaitWorktreeSetup =
      options.awaitWorktreeSetup ??
      ((target): Promise<WorktreeGitSetupOutcome> | undefined =>
        claimWorktreeGitSetup(target.projectId, target.worktreeId));
    this.notifyTurnTerminal =
      options.notifyTurnTerminal ??
      (async (event): Promise<void> => {
        const [{ getAppAdvisorWatcherService }, { isCoworkWorkspace }] =
          await Promise.all([
            import('../app-advisor/watchers'),
            import('../lib/workspace-registry'),
          ]);
        await getAppAdvisorWatcherService().handleChatTerminalEvent({
          scope: isCoworkWorkspace(event.projectId) ? 'standalone' : 'worktree',
          projectId: event.projectId,
          worktreeId: event.worktreeId,
          chatId: event.chatId,
          data: event.data,
          status: event.outcome === 'failed' ? 'failure' : 'cancelled',
          receivedAt: new Date(this.now()).toISOString(),
        });
      });
    this.worktreeSetupQueue = options.worktreeSetupQueue ?? {
      hold: async (target, turnUserMessageId): Promise<void> => {
        const { getChatQueueService } = await import('./chat-queue-service');
        getChatQueueService().holdForWorktreeSetup(target, turnUserMessageId);
      },
      release: async (target, releaseOptions): Promise<void> => {
        const { getChatQueueService } = await import('./chat-queue-service');
        getChatQueueService().releaseWorktreeSetupHold(target, releaseOptions);
      },
      takeHeld: async (
        target,
        outcome,
      ): Promise<readonly ChatSendMessageRequest[]> => {
        const { getChatQueueService } = await import('./chat-queue-service');
        return getChatQueueService().takeWorktreeSetupHeldSends(
          target,
          outcome,
        );
      },
    };
    this.resolveSendModel =
      options.resolveSendModel ??
      (async (target, stored, requested): Promise<string | undefined> => {
        const { resolveSendModelPin } =
          await import('../agents/agent-default-model');
        return resolveSendModelPin(target.projectId, stored, requested, target);
      });
    this.withPlanReviewRevision =
      options.withPlanReviewRevision ??
      (async <T>(
        request: PlanReviewApprovalRecordRequest,
        commit: () => Promise<T>,
      ): Promise<{ accepted: false } | { accepted: true; result: T }> => {
        const { withTrackedPlanRevision } =
          await import('../lib/plan-persistence');
        return withTrackedPlanRevision(
          { ...request, source: 'opencode', reviewStatus: 'approved' },
          commit,
        );
      });
    this.withPlanImplementationRevision =
      options.withPlanImplementationRevision ??
      (async <T>(
        request: PlanReviewApprovalRecordRequest,
        commit: (
          source: NonNullable<PersistedChatTab['trackedPlanSource']>,
        ) => Promise<T>,
      ): Promise<{ accepted: false } | { accepted: true; result: T }> => {
        const { withTrackedPlanRevision } =
          await import('../lib/plan-persistence');
        return withTrackedPlanRevision(
          { ...request, reviewStatus: 'approved' },
          (plan): Promise<T> => commit(plan.source),
        );
      });
    this.planHasProposalRequest =
      options.planHasProposalRequest ??
      (async (request): Promise<boolean> => {
        const { getTrackedPlan } = await import('../lib/plan-persistence');
        const plan = await getTrackedPlan(
          request.projectId,
          request.worktreeId,
          request.planId,
        );
        return (
          plan?.revisions[0]?.proposalRequestId === request.proposalRequestId
        );
      });
    this.planFileInstruction =
      options.planFileInstruction ??
      (async (request): Promise<PendingSystemInstruction | null> => {
        const { buildRemotePlanLinkInstruction } =
          await import('../lib/plan-system-instructions');
        return buildRemotePlanLinkInstruction(request);
      });
    this.planLatestRevision =
      options.planLatestRevision ??
      (async (request): Promise<number | undefined> => {
        const { getTrackedPlan } = await import('../lib/plan-persistence');
        return (
          await getTrackedPlan(
            request.projectId,
            request.worktreeId,
            request.planId,
          )
        )?.latestRevisionNumber;
      });
    this.planCreatedOutsideChats =
      options.planCreatedOutsideChats ??
      (async (request): Promise<boolean> => {
        const { getTrackedPlan } = await import('../lib/plan-persistence');
        const plan = await getTrackedPlan(
          request.projectId,
          request.worktreeId,
          request.planId,
        );
        const source = plan?.revisions[0]?.source;
        return source !== undefined && PLAN_SOURCES_OUTSIDE_CHATS.has(source);
      });
    this.approvePlanReview =
      options.approvePlanReview ??
      (async (request): Promise<boolean> => {
        const { approveProposalPlanReview } =
          await import('../canopy-runtime/plan-host-writers');
        return approveProposalPlanReview(request);
      });
    this.authorizeSend =
      options.authorizeSend ??
      (async (target): Promise<void> => {
        const { assertWorktreeChatSendNotSplitLocked } =
          await import('./chat-service');
        assertWorktreeChatSendNotSplitLocked(
          target.projectId,
          target.worktreeId,
        );
        if (
          target.allowTrustedTerminal !== true &&
          (await resolveTerminalDrivenChat(target))
        ) {
          throw new Error(
            'Terminal-backed chats cannot be driven from the revisioned renderer.',
          );
        }
      });
    this.cleanupSession =
      options.cleanupSession ??
      (async (target, signal): Promise<void> => {
        const replay = chatCloseReplay(signal);
        const currentSession = captureCloseSession(target, signal);
        const { cancelChatTurn } = await import('../lib/chat-turn-cancel');
        while (replay?.paused) await replay.paused;
        if (!currentSession()) return;
        try {
          await cancelChatTurn(target);
        } finally {
          while (replay?.paused) await replay.paused;
          if (!signal)
            await destroySession(
              target.projectId,
              target.worktreeId,
              target.chatId,
              { closesChat: true },
            );
          else if (currentSession()) {
            if (needsDelegationScopeClose(target))
              await closeDelegationScope(target);
            while (replay?.paused) await replay.paused;
            const held = !replay?.isOrphan;
            if (held ? !signal.aborted : currentSession())
              await destroySession(
                target.projectId,
                target.worktreeId,
                target.chatId,
                { retainDelegations: true, ...(held && { closesChat: true }) },
              );
          }
        }
      });
    this.turnHandoff = new ChatTurnStateHandoff({
      load: async (target): Promise<unknown> =>
        (
          await this.repository.getState(
            {
              projectId: target.projectId,
              worktreeId: target.worktreeId,
            },
            { chatIds: [] },
          )
        ).runtimeByChatId[target.chatId]?.turn,
      commit: (
        snapshot,
      ): ReturnType<ChatTurnHandoffCommits['commitHandoffSnapshot']> =>
        this.turnHandoffCommits.commitHandoffSnapshot(snapshot),
      now: this.now,
      onChange: (change): void => this.publishTurnStateChange(change),
      onCommitted: (commit): void => this.publishTurnStateCommitted(commit),
      onError: (error): void =>
        logMainProcessWarn('[chat-state] Turn-state handoff failed:', error),
    });
    this.schedule = options.schedule ?? setTimeout;
    this.repository.setCommitListener(
      (commit, wait): Promise<void> => this.publishCommit(commit, wait),
      (commit): ChatWaitOperation => this.startCommitWait(commit),
    );
  }

  public setScopePinProvider(
    provider: (scope: ChatScopeKey) => boolean,
  ): () => void {
    this.scopePinProvider = provider;
    return (): void => {
      if (this.scopePinProvider === provider) this.scopePinProvider = undefined;
    };
  }

  public hasEndedTurn(scope: ChatTurnStateScope, turnId: string): boolean {
    const state =
      this.turnHandoff.getState(scope) ??
      getChatTurnOwnership().getSnapshot(scope).committed?.state;
    return state?.endedTurnIds.includes(turnId) === true;
  }

  public observeTurnLifecycle(event: ChatTurnLifecycleEvent): void {
    try {
      this.turnHandoff.observeLifecycle(event);
    } catch {}
  }

  public async loadCommittedTurnState(
    scope: ChatTurnStateScope,
  ): Promise<PersistedChatTurnState> {
    const target = { projectId: scope.projectId, worktreeId: scope.worktreeId };
    const state = await this.repository.getState(target, { chatIds: [] });
    const recoveryError = this.repository
      .getDiagnostics(target)
      .find(
        (diagnostic) =>
          diagnostic.kind === 'unrecoverable_snapshot' ||
          diagnostic.kind === 'unrecoverable_journal',
      );
    if (recoveryError) throw new Error(recoveryError.message);
    return (
      state.runtimeByChatId[scope.chatId]?.turn ??
      serializeChatTurnState(initialChatTurnState())
    );
  }

  public async turnHasRemoteInput(
    target: ChatScopeKey & { chatId: string },
  ): Promise<boolean> {
    const state = await this.repository.getState(target, { chatIds: [] });
    const tab = state.tabsFile.tabs.find(
      (candidate) => candidate.id === target.chatId,
    );
    const archived = state.archivesFile.archived.find(
      (entry) => entry.tab.id === target.chatId,
    );
    return (
      tab?.remoteTurnLatch !== undefined ||
      archived?.tab.remoteTurnLatch !== undefined
    );
  }

  public async recordRemoteAnswer(
    target: ChatScopeKey & { chatId: string },
    requestId: string,
  ): Promise<void> {
    await this.repository.transactWith(
      target,
      (current) => planRemoteAnswer(current, target.chatId, requestId) ?? [],
      {
        source: 'renderer-command',
        mutationId: `${target.chatId}:remote-answer:${requestId}`,
        chatIds: [target.chatId],
      },
    );
  }

  public async observeTerminalPrompt(
    target: ChatScopeKey & { chatId: string },
    prompt: { promptId: string; remote: boolean; startsTurn: boolean },
  ): Promise<void> {
    await this.repository.transactWith(target, () => [], {
      source: 'provider',
      mutationId: `${target.chatId}:terminal-prompt:${prompt.promptId}`,
      chatIds: [target.chatId],
      terminalPrompt: { chatId: target.chatId, ...prompt },
    });
  }

  public getTurnState(
    scope: ChatTurnStateScope,
  ): PersistedChatTurnState | undefined {
    return this.turnHandoff.getState(scope);
  }

  public async getChatTabAndRuntime(scope: ChatTurnStateScope): Promise<{
    tab: PersistedChatTab | undefined;
    runtime: ChatRuntimeState | undefined;
  }> {
    const state = await this.repository.getState(
      { projectId: scope.projectId, worktreeId: scope.worktreeId },
      { chatIds: [scope.chatId], pageOnly: true },
    );
    return {
      tab: state.tabsFile.tabs.find((tab) => tab.id === scope.chatId),
      runtime: state.runtimeByChatId[scope.chatId],
    };
  }

  public onTurnStateChange(
    listener: (change: ChatTurnStateChange) => void,
  ): () => void {
    this.turnStateChangeListeners.add(listener);
    return (): void => {
      this.turnStateChangeListeners.delete(listener);
    };
  }

  public onTurnStateCommitted(
    listener: (commit: ChatTurnStateCommit) => void,
  ): () => void {
    this.turnStateCommittedListeners.add(listener);
    return (): void => {
      this.turnStateCommittedListeners.delete(listener);
    };
  }

  private publishTurnStateChange(change: ChatTurnStateChange): void {
    const key = JSON.stringify([
      change.scope.projectId,
      change.scope.worktreeId,
      change.scope.chatId,
    ]);
    const previous = this.retainedTerminalTurns.get(key);
    if (change.cause === 'reset') this.reducedRootTerminals.delete(key);
    const records =
      change.cause === 'reset' || previous === undefined
        ? new Map<string, ChatTurnRecord>()
        : previous;
    for (const record of [change.state.lastEnded, change.state.current])
      if (record)
        records.set(record.id, {
          ...record,
          inputIds: record.inputIds ? [...record.inputIds] : undefined,
          pauses: record.pauses.map((pause) => ({ ...pause })),
        });
    while (records.size > 64) records.delete(records.keys().next().value ?? '');
    this.retainedTerminalTurns.set(key, records);
    for (const listener of Array.from(this.turnStateChangeListeners)) {
      try {
        listener({
          ...change,
          scope: { ...change.scope },
          state: serializeChatTurnState(
            hydrateChatTurnState(change.state) ?? initialChatTurnState(),
          ),
          effects: change.effects.map((effect) => ({ ...effect })),
        });
      } catch {}
    }
  }

  private publishTurnStateCommitted(commit: ChatTurnStateCommit): void {
    this.reconcileTurnCommitFailures.delete(
      chatRuntimeHostKey(commit.scope, commit.scope.chatId),
    );
    for (const listener of Array.from(this.turnStateCommittedListeners)) {
      try {
        listener({
          ...commit,
          scope: { ...commit.scope },
          state: serializeChatTurnState(
            hydrateChatTurnState(commit.state) ?? initialChatTurnState(),
          ),
          ...(commit.effects
            ? { effects: commit.effects.map((effect) => ({ ...effect })) }
            : {}),
          ...(commit.lifecycle
            ? {
                lifecycle: commit.lifecycle.map((owner) => ({
                  ...owner,
                  inputIds: [...owner.inputIds],
                })),
              }
            : {}),
          ...(commit.timerMessages
            ? { timerMessages: structuredClone(commit.timerMessages) }
            : {}),
          ...(commit.autoRoutedModels
            ? { autoRoutedModels: { ...commit.autoRoutedModels } }
            : {}),
        });
      } catch {}
    }
  }

  public observeTurnPause(input: {
    projectId: string;
    worktreeId: string;
    chatId: string;
    type: 'PauseOpened' | 'PauseClosed';
    ownerKind: 'approval' | 'question';
    ownerId: string;
    turnId?: string;
    atMs?: number;
  }): void {
    try {
      const { projectId, worktreeId, chatId, ...observation } = input;
      this.turnHandoff.observePause(
        { projectId, worktreeId, chatId },
        observation,
      );
    } catch {}
  }

  public async commitTurnPause(
    input: Parameters<ChatStateService['observeTurnPause']>[0],
  ): Promise<void> {
    const { projectId, worktreeId, chatId, ...observation } = input;
    const scope = { projectId, worktreeId, chatId };
    this.turnHandoff.observePause(scope, observation);
    await this.turnHandoff.prepare(scope);
    await this.transactWithTurnHandoff(
      scope,
      (current) => {
        if (!current.tabsFile.tabs.some((tab) => tab.id === chatId))
          throw new Error('Canonical turn pause could not be committed');
        return [];
      },
      { source: 'provider', chatIds: [chatId], fullTranscript: true },
      undefined,
      true,
    );
  }

  private transactWithTurnHandoff(
    ...args: Parameters<ChatTurnHandoffCommits['transactWithTurnHandoff']>
  ): Promise<ChatStateCommit> {
    return this.turnHandoffCommits.transactWithTurnHandoff(...args);
  }

  public disposeTurnHandoff(): void {
    this.turnHandoff.dispose();
    this.persistedBackgroundSnapshotRequests.clear();
  }

  public async getState(request: ChatScopeKey): Promise<ChatStateSnapshot> {
    const { getChatQueueService } = await import('./chat-queue-service');
    const releaseInputHydration = this.reconcileHostRuntime
      ? getChatQueueService().beginInputHydration(
          request.projectId,
          request.worktreeId,
        )
      : undefined;
    try {
      if (this.reconcileHostRuntime) await this.recoverScopeRuntime(request);
      let state = await this.repository.getState(request);
      await this.requestPersistedBackgroundSnapshots(request, state);
      if (state.tabsFile.activeTabId)
        state = await this.repository.getState(request, {
          chatIds: [state.tabsFile.activeTabId],
          pageOnly: true,
        });
      const stale = (state.tabsFile.pendingQuestions ?? []).filter(
        isOrphanedSecretRequest,
      );
      if (stale.length > 0) {
        state = {
          ...state,
          tabsFile: {
            ...state.tabsFile,
            pendingQuestions: state.tabsFile.pendingQuestions?.filter(
              (question) => !stale.includes(question),
            ),
          },
        };
        for (const question of stale)
          void this.consumePendingQuestion(
            request,
            question.chatId,
            question.requestId,
          ).catch(() => undefined);
      }
      for (const question of state.tabsFile.pendingQuestions ?? []) {
        this.pendingQuestionScopes.set(question.requestId, {
          ...request,
          chatId: question.chatId,
        });
      }
      const recoveryError = this.repository
        .getDiagnostics(request)
        .find(
          (diagnostic) =>
            diagnostic.kind === 'unrecoverable_snapshot' ||
            diagnostic.kind === 'unrecoverable_journal',
        )?.message;
      const runtimeByChatId = { ...state.runtimeByChatId };
      if (this.reconcileHostRuntime)
        for (const tab of state.tabsFile.tabs) {
          const runtime = runtimeByChatId[tab.id] ?? {
            status: 'idle' as const,
            queuedMessageIds: [],
          };
          runtimeByChatId[tab.id] = {
            ...runtime,
            steeringCapabilities: liveSteeringCapabilities({
              ...request,
              chatId: tab.id,
            }),
          };
        }
      for (const chatId of Object.keys(runtimeByChatId)) {
        const runtime = runtimeByChatId[chatId];
        if (runtime !== undefined) {
          runtimeByChatId[chatId] = projectChatRuntime(runtime);
        }
      }
      if (this.reconcileHostRuntime) {
        for (const tab of state.tabsFile.tabs) {
          if (
            tab.kind === 'file' ||
            !isTerminalBackedInterfaceMode(tab.interfaceMode)
          )
            continue;
          setImmediate(() => {
            void import('../integration/claude-terminal-session-service')
              .then(({ getClaudeTerminalSessionService }) =>
                getClaudeTerminalSessionService().resumePendingObservations({
                  ...request,
                  chatId: tab.id,
                }),
              )
              .catch((error: unknown) => {
                logMainProcessWarn(
                  '[chat-state] Could not resume terminal watcher observations:',
                  error,
                );
              });
          });
        }
      }
      return {
        schemaVersion: 1,
        projectId: request.projectId,
        worktreeId: request.worktreeId,
        revision: state.tabsFile.revision ?? 0,
        tabsFile: {
          ...state.tabsFile,
          tabs: state.tabsFile.tabs.map((tab) => ({
            ...tab,
            messages: Object.prototype.propertyIsEnumerable.call(
              tab,
              'messages',
            )
              ? tab.messages
              : [],
            ...(tab.transcript
              ? {
                  transcript: tab.transcript,
                  transcriptLoaded: Object.prototype.propertyIsEnumerable.call(
                    tab,
                    'messages',
                  ),
                }
              : {}),
          })),
        },
        archives: state.archivesFile.archived.map((entry) =>
          toArchivedChatSummary(entry, this.now()),
        ),
        runtimeByChatId,
        queue: getChatQueueService().getWorktreeSnapshots(
          request.projectId,
          request.worktreeId,
        ),
        ...(recoveryError ? { recoveryError } : {}),
      };
    } finally {
      releaseInputHydration?.();
    }
  }

  private recoverScopeRuntime(scope: ChatScopeKey): Promise<void> {
    const key = chatScopeLifecycleKey(scope);
    const running = this.scopeRuntimeRecoveries.get(key);
    if (running) return running;
    const recovery = this.reconcileScopeRuntime(scope).finally(() => {
      this.scopeRuntimeRecoveries.delete(key);
    });
    this.scopeRuntimeRecoveries.set(key, recovery);
    return recovery;
  }

  private async reconcileScopeRuntime(scope: ChatScopeKey): Promise<void> {
    const read = await this.repository.getState(scope);
    if (this.repository.isAbsentScope(scope)) return;
    await this.requestPersistedBackgroundSnapshots(scope, read);
    await this.reconcileRuntimeHosts(scope, read);
    await this.clearStaleTransientRetryRuntime(scope);
  }

  private async requestPersistedBackgroundSnapshots(
    scope: ChatScopeKey,
    state: CanonicalChatState,
  ): Promise<void> {
    for (const tab of state.tabsFile.tabs) {
      if (tab.kind === 'file') continue;
      const turn = hydrateChatTurnState(state.runtimeByChatId[tab.id]?.turn);
      if (
        !isBackgroundTurnState(turn) &&
        !(
          turn?.background.native.length ||
          turn?.background.managed.live ||
          turn?.background.managed.queued
        )
      ) {
        continue;
      }
      const tabProvider =
        tab.providerType ??
        (tab.model ? getProviderForModel(tab.model) : undefined);
      const provider =
        tabProvider === 'ollama'
          ? tab.model
            ? getExecutionHarnessForModel(tab.model, tab.executionHarness)
            : tab.executionHarness
          : tabProvider;
      if (
        provider !== 'claude' &&
        provider !== 'codex' &&
        provider !== 'cursor' &&
        provider !== 'copilot' &&
        provider !== 'antigravity' &&
        provider !== 'opencode'
      ) {
        continue;
      }
      const key = JSON.stringify([scope.projectId, scope.worktreeId, tab.id]);
      if (this.persistedBackgroundSnapshotRequests.has(key)) continue;
      this.persistedBackgroundSnapshotRequests.add(key);
      try {
        const { claudeRuntime } =
          await import('@canopy/core-runtime/node/agent/providers/claude');
        claudeRuntime().requestBackgroundSnapshot({
          provider,
          ...scope,
          chatId: tab.id,
        });
      } catch {
        this.persistedBackgroundSnapshotRequests.delete(key);
      }
    }
  }

  public async recoverHostRuntime(
    scope: ChatScopeKey,
  ): Promise<ChatHostRuntimeRecovery> {
    const { getChatQueueService } = await import('./chat-queue-service');
    const releaseInputHydration = this.reconcileHostRuntime
      ? getChatQueueService().beginInputHydration(
          scope.projectId,
          scope.worktreeId,
        )
      : undefined;
    try {
      if (this.reconcileHostRuntime) await this.recoverScopeRuntime(scope);
      const state = await this.repository.getState(scope);
      await this.requestPersistedBackgroundSnapshots(scope, state);
      return {
        tabs: state.tabsFile.tabs,
        runtimeByChatId: state.runtimeByChatId,
      };
    } finally {
      releaseInputHydration?.();
    }
  }

  public hasMutation(
    request: ChatScopeKey,
    mutationId: string,
  ): Promise<boolean> {
    return this.repository.hasMutation(request, mutationId);
  }

  public async isTurnOpen(
    scope: ChatScopeKey,
    chatId: string,
    turnUserMessageId: string,
  ): Promise<boolean> {
    const state = await this.repository.getState(scope);
    const runtime = state.runtimeByChatId[chatId];
    return (
      runtime !== undefined &&
      ['starting', 'streaming', 'awaiting_input', 'completing'].includes(
        runtime.status,
      ) &&
      runtime.activeTurn?.userMessageId === turnUserMessageId
    );
  }

  public async turnOutcome(
    target: ChatScopeKey & { chatId: string; userMessageId: string | null },
  ): Promise<ChatTurnOutcome> {
    const { chatId } = target;
    const read = (fullTranscript: boolean): Promise<CanonicalChatState> =>
      this.repository.getState(target, {
        chatIds: [chatId],
        ...(fullTranscript ? { fullTranscript: true } : { pageOnly: true }),
      });
    const state = await read(target.userMessageId === null);
    const archived = state.archivesFile.archived.find(
      (entry) => entry.tab.id === chatId,
    )?.tab;
    const tab = state.tabsFile.tabs.find(
      (candidate) => candidate.id === chatId,
    );
    if (!tab) {
      if (!archived) return 'pending';
      if (target.userMessageId === null) return 'completed';
      const succession = resolveTurnSuccession(
        archived.interruptedTurns,
        target.userMessageId,
      );
      if (succession.abandoned || succession.awaitingResume) {
        return 'cancelled';
      }
      return (
        recordedTurnEnd(archived.turnEnds, succession.userMessageId) ??
        archived.unacceptedTurnEnds?.[succession.userMessageId] ??
        'completed'
      );
    }
    const watchedUserMessageId =
      target.userMessageId ??
      tab.messages.find((message) => message.role === 'user')?.id ??
      null;
    if (watchedUserMessageId === null) return 'pending';
    return recordedTurnOutcome(
      tab,
      state.runtimeByChatId[chatId],
      watchedUserMessageId,
      async (id) => {
        const { getChatQueueService } = await import('./chat-queue-service');
        return getChatQueueService().holdsUserMessage(target, id);
      },
      async () =>
        target.userMessageId === null
          ? []
          : ((await read(true)).tabsFile.tabs.find(
              (candidate) => candidate.id === chatId,
            )?.messages ?? []),
    );
  }

  public async settledTurn(
    target: ChatScopeKey & { chatId: string; userMessageId: string | null },
  ): Promise<{
    outcome: ChatTurnOutcome;
    userMessageId: string | null;
    abandoned: boolean;
    endedAt?: number;
    endReason?: 'unaccepted' | 'abandoned';
  }> {
    const outcome = await this.turnOutcome(target);
    if (target.userMessageId === null) {
      return { outcome, userMessageId: null, abandoned: false };
    }
    const succession = await this.turnSuccession({
      ...target,
      userMessageId: target.userMessageId,
    });
    const state = await this.repository.getState(target, {
      chatIds: [target.chatId],
      pageOnly: true,
    });
    const tab =
      state.tabsFile.tabs.find((candidate) => candidate.id === target.chatId) ??
      state.archivesFile.archived.find(
        (candidate) => candidate.tab.id === target.chatId,
      )?.tab;
    const endedAt = tab?.turnEnds?.[succession.userMessageId]?.endedAt;
    return {
      outcome,
      ...succession,
      ...(endedAt !== undefined ? { endedAt } : {}),
      ...(succession.abandoned
        ? { endReason: 'abandoned' }
        : tab?.unacceptedTurnEnds?.[succession.userMessageId] !== undefined
          ? { endReason: 'unaccepted' }
          : {}),
    };
  }

  private committedCancellation(
    commit: ChatStateCommit,
    target: ChatScopeKey & { chatId: string },
    turn: ChatTurnStopIdentity,
  ): CommittedChatTurnCancellation | undefined {
    const state = commit.state;
    const tab =
      state.tabsFile.tabs.find((candidate) => candidate.id === target.chatId) ??
      state.archivesFile.archived.find(
        (candidate) => candidate.tab.id === target.chatId,
      )?.tab;
    if (recordedTurnEnd(tab?.turnEnds, turn.userMessageId) !== 'cancelled')
      return undefined;
    const endedAt = tab?.turnEnds?.[turn.userMessageId]?.endedAt;
    const runtime = state.runtimeByChatId[target.chatId];
    const receipt = runtime?.turn;
    if (receipt?.current?.userMessageId === turn.userMessageId)
      return undefined;
    if (endedAt === undefined) return undefined;
    if (turn.executionTurnId !== undefined) {
      const record = receipt?.lastEnded;
      if (
        record?.id !== turn.executionTurnId ||
        record?.userMessageId !== turn.userMessageId ||
        record.outcome !== 'cancelled' ||
        record.endedAtMs !== endedAt
      )
        return undefined;
    }
    return { ...turn, endedAt };
  }

  public async turnReplyMessages(
    target: ChatScopeKey & { chatId: string; userMessageId: string | null },
  ): Promise<PersistedChatMessage[] | null> {
    const turn = await this.readTurnMessages(target);
    if (turn.opening)
      return turnMessages(turn.messages, turn.opening.id, turn.provisional);
    return target.userMessageId === null
      ? turn.messages.filter(
          (message) =>
            message.role !== 'user' || !turn.provisional.has(message.id),
        )
      : null;
  }

  private async readTurnMessages(
    target: ChatScopeKey & { chatId: string; userMessageId: string | null },
  ): Promise<{
    opening: PersistedChatMessage | undefined;
    messages: PersistedChatMessage[];
    provisional: ReadonlySet<string>;
  }> {
    const { getChatQueueService } = await import('./chat-queue-service');
    const queue = getChatQueueService();
    const opens = (
      message: PersistedChatMessage,
      provisional: ReadonlySet<string>,
    ): boolean =>
      message.role === 'user' &&
      (target.userMessageId === null
        ? isUserTurnBoundary(message) && !provisional.has(message.id)
        : message.id === target.userMessageId);
    const { value: provisional, messages } =
      await this.repository.readTranscriptTail(
        target,
        target.chatId,
        { chatIds: [target.chatId], pageOnly: true },
        {
          fromState: (state) =>
            provisionalTurnIds(
              state,
              target.chatId,
              queue.dispatchingUserMessageId(target),
            ),
          reachedStart: (ids, page) =>
            page.some((message) => opens(message, ids)),
        },
      );
    const opening = messages
      .filter((message) => opens(message, provisional))
      .pop();
    return { opening, messages, provisional };
  }

  public async turnSuccession(
    target: ChatScopeKey & { chatId: string; userMessageId: string },
  ): Promise<{ userMessageId: string; abandoned: boolean }> {
    const state = await this.repository.getState(target, {
      chatIds: [target.chatId],
      pageOnly: true,
    });
    const tab =
      state.tabsFile.tabs.find((candidate) => candidate.id === target.chatId) ??
      state.archivesFile.archived.find(
        (entry) => entry.tab.id === target.chatId,
      )?.tab;
    const { userMessageId, abandoned } = resolveTurnSuccession(
      tab?.interruptedTurns,
      target.userMessageId,
    );
    return { userMessageId, abandoned };
  }

  public hasTranscriptMessage(
    request: ChatScopeKey,
    chatId: string,
    messageId: string,
  ): Promise<boolean> {
    return this.repository.hasMessage(request, chatId, messageId);
  }

  public resultByGeneration(
    scope: ChatScopeKey,
    ...args: Parameters<DelegationRegistryOperations['resultByGeneration']>
  ): Promise<
    Awaited<ReturnType<DelegationRegistryOperations['resultByGeneration']>>
  > {
    return this.childStreamRepository().resultByGeneration(scope, ...args);
  }

  public generation(
    scope: ChatScopeKey,
    ...args: Parameters<DelegationRegistryOperations['generation']>
  ): Promise<Awaited<ReturnType<DelegationRegistryOperations['generation']>>> {
    return this.childStreamRepository().generation(scope, ...args);
  }

  public generationsPage(
    scope: ChatScopeKey,
    ...args: Parameters<DelegationRegistryOperations['generationsPage']>
  ): Promise<
    Awaited<ReturnType<DelegationRegistryOperations['generationsPage']>>
  > {
    return this.childStreamRepository().generationsPage(scope, ...args);
  }

  public getChildStreamState(
    scope: ChatScopeKey,
    target: TranscriptTarget,
  ): Promise<TranscriptStreamDescriptor | undefined> {
    return this.childStreamRepository().getChildStreamState(scope, target);
  }

  public readStoredParentMessage(
    scope: ChatScopeKey,
    chatId: string,
    messageId: string,
  ): Promise<PersistedChatMessage | undefined> {
    return this.childStreamRepository().readStoredParentMessage(
      scope,
      chatId,
      messageId,
    );
  }

  public childStreamCompatibilityPage(
    scope: ChatScopeKey,
    request: ChildStreamCompatibilityPageRequest,
  ): Promise<ChildStreamCompatibilityPageReply> {
    return this.childStreamRepository().childStreamCompatibilityPage(
      scope,
      request,
    );
  }

  public searchTranscript(
    request: ChatTranscriptSearchRequest,
    signal?: AbortSignal,
  ): Promise<ChatTranscriptSearchResult> {
    if (request.target && request.target.chatId !== request.chatId)
      return Promise.reject(new Error('Unknown child stream'));
    return this.repository.search(request, signal);
  }

  public async getTranscriptPage(
    request: ChatTranscriptPageRequest,
  ): Promise<TranscriptPage> {
    if (request.standaloneHistory) {
      return (await this.historyPort()).getTranscriptPage(request);
    }
    if (request.archivedContainerId) {
      const backend = await this.archivedContainerBackend(
        request.projectId,
        request.archivedContainerId,
      );
      return backend.page(
        request.chatId,
        request.before,
        request.transcriptRevision,
        request,
      );
    }
    return this.repository.page(
      request,
      request.chatId,
      request.before,
      request.transcriptRevision,
      request,
    );
  }

  public async readDelegationItems(
    request: ChatScopeKey & {
      chatId: string;
      archivedContainerId?: string;
      standaloneHistory?: boolean;
    } & DelegationRun,
  ): Promise<AgentDelegationTranscriptItem[]> {
    const run = {
      delegationId: request.delegationId,
      runGeneration: request.runGeneration,
    };
    if (request.standaloneHistory) {
      const { readHistoryDelegationItems } =
        await import('../canopy-runtime/daemon-delegation-route');
      return readHistoryDelegationItems({
        ...request,
        standaloneHistory: true,
      });
    }
    if (request.archivedContainerId) {
      const backend = await this.archivedContainerBackend(
        request.projectId,
        request.archivedContainerId,
      );
      return backend.readDelegationItems(request.chatId, run);
    }
    return this.repository.readDelegationItems(request, request.chatId, run);
  }

  public async readToolOutput(
    request: ChatToolOutputRequest,
    signal?: AbortSignal,
  ): Promise<ChatToolOutputResponse> {
    if (request.standaloneHistory)
      return (await this.historyPort()).readToolOutput(request, signal);
    const backend = await this.readArchiveBackend(request);
    if (backend) {
      return backend.toolOutput(
        request.chatId,
        request.messageId,
        request.toolUseId,
        request.reference,
        request.offset,
        request.limit,
        signal,
        request,
      );
    }
    return this.repository.toolOutput(
      request,
      request.chatId,
      request.messageId,
      request.toolUseId,
      request.reference,
      request.offset,
      request.limit,
      signal,
      request,
    );
  }

  public async readTranscriptContent(
    request: ChatTranscriptContentRequest,
    signal?: AbortSignal,
  ): Promise<ChatToolOutputResponse> {
    if (request.standaloneHistory) {
      const port = await this.historyPort();
      if (!port.readTranscriptContent)
        throw new Error('Archived content is unavailable');
      return port.readTranscriptContent(request, signal);
    }
    if (request.archivedContainerId) {
      const backend = await this.archivedContainerBackend(
        request.projectId,
        request.archivedContainerId,
      );
      return backend.content(request, signal);
    }
    return this.repository.content(request, signal);
  }

  public async getTranscriptBlocks(
    request: ChatTranscriptBlocksRequest,
    signal?: AbortSignal,
  ): Promise<ChatTranscriptBlocksPage> {
    if (request.standaloneHistory) {
      const port = await this.historyPort();
      if (!port.getTranscriptBlocks)
        throw new Error('Archived transcript blocks are unavailable');
      return port.getTranscriptBlocks(request, signal);
    }
    if (request.archivedContainerId) {
      const backend = await this.archivedContainerBackend(
        request.projectId,
        request.archivedContainerId,
      );
      return backend.blocks(request, signal);
    }
    return this.repository.blocks(request, signal);
  }

  public async findVisualReference(
    scope: { projectId: string; worktreeId: string },
    chatId: string,
    match:
      | { readonly messageId: string; readonly toolUseId: string }
      | { readonly visualId: string },
  ): Promise<
    | {
        messageId: string;
        toolUseId: string;
        reference: PersistedVisualReference;
      }
    | undefined
  > {
    return this.repository.visualReference(scope, chatId, match);
  }

  public async readMessageAttachmentPaths(request: {
    projectId: string;
    worktreeId: string;
    chatId: string;
    messageId: string;
  }): Promise<
    | { readonly kind: 'read'; readonly attachmentPaths?: readonly string[] }
    | { readonly kind: 'unavailable' }
  > {
    const read = await this.repository.readLiveCommittedMessage(
      { projectId: request.projectId, worktreeId: request.worktreeId },
      request.chatId,
      request.messageId,
    );
    if (read.kind !== 'read') return { kind: 'unavailable' };
    const message = read.message;
    return message?.role === 'user' && message.attachmentPaths !== undefined
      ? { kind: 'read', attachmentPaths: message.attachmentPaths }
      : { kind: 'read' };
  }

  public async readVisual(
    request: ChatVisualReadRequest,
    signal?: AbortSignal,
  ): Promise<ChatVisualReadResponse> {
    if (request.standaloneHistory)
      return (await this.historyPort()).readVisual(request, signal);
    const backend = await this.readArchiveBackend(request);
    if (backend)
      return backend.visual(
        request.chatId,
        request.messageId,
        request.toolUseId,
        request.reference,
        request.offset,
        request.limit,
        signal,
      );
    return this.repository.visual(
      request,
      request.chatId,
      request.messageId,
      request.toolUseId,
      request.reference,
      request.offset,
      request.limit,
      signal,
    );
  }

  private async readArchiveBackend(request: {
    projectId: string;
    chatId: string;
    standaloneHistory?: boolean;
    archivedContainerId?: string;
  }): Promise<ArchiveChatBackend | undefined> {
    if (request.archivedContainerId)
      return this.archivedContainerBackend(
        request.projectId,
        request.archivedContainerId,
      );
    return undefined;
  }

  private async historyPort(): Promise<ChatStateCommandPort> {
    const { getActiveDesktopRuntime } =
      await import('../canopy-runtime/desktop-runtime');
    const port = getActiveDesktopRuntime().daemonChatStatePort;
    if (!port) {
      const { historyReadFailure } =
        await import('../canopy-runtime/daemon-chat-history-reads');
      throw historyReadFailure();
    }
    return port;
  }

  private archivedContainerBackend(
    projectId: string,
    containerId: string,
  ): Promise<ArchiveChatBackend> {
    return this.archiveBackend(
      JSON.stringify(['container', projectId, containerId]),
      async () => {
        const [{ getArchivedContainerChatStorage }, { ChatStateV2Backend }] =
          await Promise.all([
            import('../lib/archived-containers'),
            import('./chat-state-v2-backend'),
          ]);
        const store = await getArchivedContainerChatStorage(
          projectId,
          containerId,
        );
        return new ChatStateV2Backend(store);
      },
    );
  }

  private archiveBackend(
    key: string,
    create: () => Promise<ArchiveChatBackend>,
  ): Promise<ArchiveChatBackend> {
    const cached = this.archiveBackends.get(key);
    if (cached) {
      this.archiveBackends.delete(key);
      this.archiveBackends.set(key, cached);
      return cached;
    }
    const loading = create();
    this.archiveBackends.set(key, loading);
    if (this.archiveBackends.size > ARCHIVE_BACKEND_CACHE_LIMIT) {
      const oldest = this.archiveBackends.keys().next();
      if (!oldest.done) this.archiveBackends.delete(oldest.value);
    }
    void loading.catch(() => {
      if (this.archiveBackends.get(key) === loading) {
        this.archiveBackends.delete(key);
      }
    });
    return loading;
  }

  private hasUncommittedTurnState(
    target: ChatTurnStateScope,
    committed?: PersistedChatTurnState,
  ): boolean {
    if (committed) this.turnHandoff.seedFromState(target, committed);
    const snapshot = this.turnHandoff.snapshotNow(target);
    return snapshot !== undefined && this.turnHandoff.isCurrent(snapshot);
  }

  private async commitDeferredTurnState(
    target: ChatTurnStateScope,
  ): Promise<void> {
    await this.turnHandoff.flush(target);
    const key = chatRuntimeHostKey(target, target.chatId);
    if (!this.hasUncommittedTurnState(target)) {
      this.reconcileTurnCommitFailures.delete(key);
      return;
    }
    const failures = (this.reconcileTurnCommitFailures.get(key) ?? 0) + 1;
    this.reconcileTurnCommitFailures.set(key, failures);
    if (failures !== RECONCILE_TURN_COMMIT_STALL_PASSES) return;
    logMainProcessWarn(
      '[chat-state] Turn state keeps failing to commit; host reconciliation is waiting for it:',
      { chatId: target.chatId },
    );
    try {
      this.recordDiagnostic({
        version: 1,
        timestamp: new Date(this.now()).toISOString(),
        kind: 'turn_state_commit_stalled',
        sessionKey: `${target.projectId}/${target.worktreeId}/${target.chatId}`,
        projectId: target.projectId,
        worktreeId: target.worktreeId,
        chatId: target.chatId,
        providerType: 'unknown',
      });
    } catch {}
  }

  private async reconcileRuntimeHosts(
    scope: ChatScopeKey,
    state: CanonicalChatState,
    settleWithoutQueueRecovery = false,
  ): Promise<CanonicalChatState> {
    const [
      { getChatQueueService },
      { getClaudeTerminalSessionService },
      { getE2eInjectedLiveTurnChatIds },
    ] = await Promise.all([
      import('./chat-queue-service'),
      import('../integration/claude-terminal-session-service'),
      __CANOPY_E2E__
        ? import('../lib/e2e-injected-turns')
        : { getE2eInjectedLiveTurnChatIds: (): string[] => [] },
    ]);
    const queueService = getChatQueueService();
    const hydratedTargets = new Map<
      string,
      ChatScopeKey & { chatId: string }
    >();
    for (const tab of settleWithoutQueueRecovery ? [] : state.tabsFile.tabs) {
      if (tab.kind === 'file') continue;
      const runtime = state.runtimeByChatId[tab.id];
      const durableQueueIds = new Set(runtime?.queuedMessageIds ?? []);
      const inputLedger = isInputLedger(tab.inputDelivery)
        ? tab.inputDelivery
        : undefined;
      const queuedLedgerRowFor = (
        message: PersistedHostQueuedMessage,
      ): InputRow | undefined => {
        if (!inputLedger) return undefined;
        const byMessageId = inputLedger.rows.find(
          (row) => row.id === message.id && row.state === 'queued',
        );
        if (byMessageId) return byMessageId;
        return inputLedger.rows.find(
          (row) =>
            row.id === message.request.userMessageId && row.state === 'queued',
        );
      };
      const takenByClaims = queueCopiesTakenByClaims(inputLedger);
      for (const message of runtime?.queuedMessages ?? []) {
        if (takenByClaims.has(message.id)) continue;
        const ledgerRow = queuedLedgerRowFor(message);
        const hydrationOptions:
          | []
          | [{ ordinaryOnly?: true; creditRefused?: true }] =
          ledgerRow?.ordinaryOnly === true ||
          tab.aiCreditsNoBillingSource !== undefined
            ? [
                {
                  ...(ledgerRow?.ordinaryOnly === true
                    ? { ordinaryOnly: true }
                    : {}),
                  ...(tab.aiCreditsNoBillingSource
                    ? { creditRefused: true }
                    : {}),
                },
              ]
            : [];
        if (message.dispatching === true && !durableQueueIds.has(message.id)) {
          queueService.hydratePersistedInput(
            message.request,
            message.id,
            message.origin,
            message.enqueuedAtMs,
            message.authenticationAttemptId,
            message.requiredAccountProxyConnectionId,
            {
              atHead: true,
              ...hydrationOptions[0],
              ...(message.revision !== undefined
                ? { revision: message.revision }
                : {}),
            },
          );
          hydratedTargets.set(tab.id, { ...scope, chatId: tab.id });
          continue;
        }
        if (!durableQueueIds.has(message.id)) continue;
        queueService.hydratePersistedInput(
          message.request,
          message.id,
          message.origin,
          message.enqueuedAtMs,
          message.authenticationAttemptId,
          message.requiredAccountProxyConnectionId,
          ...withQueuedRevision(hydrationOptions, message.revision),
        );
        hydratedTargets.set(tab.id, { ...scope, chatId: tab.id });
      }
      if (inputLedger) {
        for (const row of [...inputLedger.rows]
          .filter(
            (candidate) =>
              candidate.state === 'queued' && durableQueueIds.has(candidate.id),
          )
          .sort((left, right) => left.createdAt - right.createdAt)) {
          if (row.ordinaryOnly === true) {
            queueService.hydratePersistedInput(
              row.payload,
              row.id,
              row.origin ?? 'desktop',
              row.createdAt,
              undefined,
              undefined,
              {
                ordinaryOnly: true,
                ...(tab.aiCreditsNoBillingSource
                  ? { creditRefused: true }
                  : {}),
              },
            );
          } else {
            const hydration: Parameters<
              typeof queueService.hydratePersistedInput
            > = tab.aiCreditsNoBillingSource
              ? [
                  row.payload,
                  row.id,
                  row.origin ?? 'desktop',
                  row.createdAt,
                  undefined,
                  undefined,
                  { creditRefused: true },
                ]
              : [row.payload, row.id, row.origin ?? 'desktop', row.createdAt];
            queueService.hydratePersistedInput(...hydration);
          }
          hydratedTargets.set(tab.id, { ...scope, chatId: tab.id });
        }
      }
      for (const message of runtime?.queuedMessages ?? []) {
        if (message.admitting !== true || durableQueueIds.has(message.id))
          continue;
        const userMessageId = message.request.userMessageId;
        if (await this.repository.hasMessage(scope, tab.id, userMessageId))
          continue;
        if (
          isInputLedger(tab.inputDelivery) &&
          tab.inputDelivery.rows.some(
            (row) => row.payload.userMessageId === userMessageId,
          )
        )
          continue;
        if (
          (runtime?.queuedMessages ?? []).some(
            (queued) =>
              durableQueueIds.has(queued.id) &&
              queued.request.userMessageId === userMessageId,
          )
        )
          continue;
        const currentRuntime = (
          await this.repository.getState(scope, { chatIds: [tab.id] })
        ).runtimeByChatId[tab.id];
        if (
          this.acceptedSendsInFlight.has(
            JSON.stringify([
              scope.projectId,
              scope.worktreeId,
              tab.id,
              userMessageId,
            ]),
          ) ||
          !currentRuntime?.queuedMessages?.some(
            (entry) => entry.id === message.id && entry.admitting === true,
          )
        )
          continue;
        if (message.remoteCommandId !== undefined) {
          await this.rejectRecoveredRemoteAdmission(
            scope,
            tab.id,
            message.request,
            message.remoteCommandId,
          );
          continue;
        }
        const hydrationOptions:
          | []
          | [{ ordinaryOnly?: true; creditRefused?: true }] =
          queuedLedgerRowFor(message)?.ordinaryOnly === true ||
          tab.aiCreditsNoBillingSource !== undefined
            ? [
                {
                  ...(queuedLedgerRowFor(message)?.ordinaryOnly === true
                    ? { ordinaryOnly: true }
                    : {}),
                  ...(tab.aiCreditsNoBillingSource
                    ? { creditRefused: true }
                    : {}),
                },
              ]
            : [];
        queueService.hydratePersistedInput(
          message.request,
          message.id,
          message.origin,
          message.enqueuedAtMs,
          message.authenticationAttemptId,
          message.requiredAccountProxyConnectionId,
          ...withQueuedRevision(hydrationOptions, message.revision),
        );
        hydratedTargets.set(tab.id, { ...scope, chatId: tab.id });
      }
    }
    const selectedChatIds = new Set(Object.keys(state.runtimeByChatId));
    const restartChatIds = new Set<string>();
    const deferredChatIds = new Set<string>();
    let commit: ChatStateCommit;
    try {
      commit = await this.repository.transactWith(
        scope,
        async (current) => {
          const activeChatIds = new Set([
            ...getActiveChatIds(scope.projectId, scope.worktreeId),
            ...getE2eInjectedLiveTurnChatIds(scope.projectId, scope.worktreeId),
          ]);
          const hostQueueIds = queueService.reconciledQueueIds(
            scope.projectId,
            scope.worktreeId,
          );
          const arrivingIds = queueService.arrivingRowIds(
            scope.projectId,
            scope.worktreeId,
          );
          const mutations: ChatCoreMutation[] = [];
          for (const [chatId, runtime] of Object.entries(
            current.runtimeByChatId,
          )) {
            if (!selectedChatIds.has(chatId)) continue;
            const tab = current.tabsFile.tabs.find(
              (candidate) => candidate.id === chatId,
            );
            if (!tab || tab.kind === 'file') continue;
            const openTimer = tab.messages.some((message) =>
              message.blocks.some(
                (block) =>
                  block.type === 'turn_timer' &&
                  block.completedAt == null &&
                  (block.pausedAt == null || block.resumedAt != null),
              ),
            );
            const terminalActive =
              tab.claudeTerminal &&
              ['running', 'starting'].includes(tab.claudeTerminal.turnState);
            const unfinished = [
              'queued',
              'starting',
              'streaming',
              'awaiting_input',
              'completing',
            ].includes(runtime.status);
            const reducerTurn = hydrateChatTurnState(runtime.turn);
            const openTurnPauseOwner = [
              reducerTurn?.current,
              reducerTurn?.lastEnded,
            ].some((turn) =>
              turn?.pauses.some((pause) => pause.endedAtMs === undefined),
            );
            const reducerTurnNeedsRestart =
              reducerTurn?.current !== undefined || openTurnPauseOwner;
            const hasArchiveHandoff =
              settleWithoutQueueRecovery &&
              runtime.queuedMessages?.some(
                (row) => row.admitting === true || row.dispatching === true,
              ) === true;
            if (
              !unfinished &&
              !terminalActive &&
              !(
                openTimer && ['idle', 'interrupted'].includes(runtime.status)
              ) &&
              !reducerTurnNeedsRestart &&
              !hasArchiveHandoff
            )
              continue;
            const takenByClaims = queueCopiesTakenByClaims(tab.inputDelivery);
            const liveIds = (hostQueueIds.get(chatId) ?? []).filter(
              (id) => !takenByClaims.has(id),
            );
            const arriving = arrivingIds.get(chatId);
            const queuedMessageIds = settleWithoutQueueRecovery
              ? runtime.queuedMessageIds
              : arriving
                ? [
                    ...liveIds,
                    ...runtime.queuedMessageIds.filter(
                      (id) => arriving.has(id) && !liveIds.includes(id),
                    ),
                  ]
                : liveIds;
            if (
              runtime.status === 'queued' &&
              queuedMessageIds.length > 0 &&
              !hasArchiveHandoff &&
              (!settleWithoutQueueRecovery || runtime.activeTurn === undefined)
            ) {
              if (
                JSON.stringify(queuedMessageIds) !==
                JSON.stringify(runtime.queuedMessageIds)
              ) {
                mutations.push({
                  type: 'runtime.patched',
                  chatId,
                  runtime: { ...runtime, queuedMessageIds },
                });
              }
              continue;
            }
            const target = { ...scope, chatId };
            const terminal = getClaudeTerminalSessionService().getState(
              scope.projectId,
              scope.worktreeId,
              chatId,
            );
            if (
              activeChatIds.has(chatId) ||
              (terminal && !['exited', 'error'].includes(terminal.turnState)) ||
              queueService.isTurnActive(target) ||
              (hasArchiveHandoff &&
                (liveIds.length > 0 || (arriving?.size ?? 0) > 0)) ||
              this.dispatchesInFlight.has(chatRuntimeHostKey(scope, chatId))
            ) {
              continue;
            }
            if (this.hasUncommittedTurnState(target, runtime.turn)) {
              deferredChatIds.add(chatId);
              continue;
            }
            const runtimeForSettlement = hasArchiveHandoff
              ? {
                  ...runtime,
                  queuedMessageIds: [
                    ...new Set([
                      ...queuedMessageIds,
                      ...(runtime.queuedMessages ?? [])
                        .filter(
                          (row) =>
                            row.admitting === true || row.dispatching === true,
                        )
                        .map((row) => row.id),
                    ]),
                  ],
                  queuedMessages: runtime.queuedMessages?.map((row) => {
                    const held = { ...row };
                    delete held.admitting;
                    delete held.dispatching;
                    return held;
                  }),
                }
              : runtime;
            if (
              hasArchiveHandoff &&
              (!unfinished || runtime.status === 'queued') &&
              !runtime.activeTurn &&
              !terminalActive &&
              !openTimer &&
              !reducerTurnNeedsRestart
            ) {
              mutations.push({
                type: 'runtime.patched',
                chatId,
                runtime: runtimeForSettlement,
              });
              continue;
            }
            this.reconcileTurnCommitFailures.delete(
              chatRuntimeHostKey(scope, chatId),
            );
            if (reducerTurnNeedsRestart) {
              this.turnHandoff.prepareRestart(target);
              restartChatIds.add(chatId);
            }
            const now = this.now();
            const settlement = await buildPersistedTurnSettlement(
              chatId,
              tab.messages,
              runtimeForSettlement,
              now,
              hasArchiveHandoff
                ? runtimeForSettlement.queuedMessageIds
                : queuedMessageIds,
              tab,
              {
                pendingQuestion: (current.tabsFile.pendingQuestions ?? []).some(
                  (question) =>
                    question.chatId === chatId && question.delivery !== 'async',
                ),
                terminalActive: terminalActive === true,
                hasShutdownRecord: (userMessageId) =>
                  hasShutdownRecordForTurn(chatId, userMessageId),
              },
            );
            if (
              settlement.outcome === 'interrupted' &&
              isRealWorkspaceTarget(target)
            ) {
              await recordInterruptedChats([
                {
                  ...target,
                  provider:
                    tab.providerType ??
                    (tab.model ? getProviderForModel(tab.model) : undefined) ??
                    'claude',
                  detectedAt: now,
                  resumeReason: 'app_shutdown',
                  interruptedUserMessageId:
                    runtime.activeTurn?.userMessageId ??
                    runtime.turn?.current?.userMessageId,
                  turnStartedAt: runtime.activeTurn
                    ? runtime.activeTurn.startedAt
                    : runtime.turn?.current?.startedAtMs,
                  workspaceName: '',
                  chatTitle: tab.title ?? '',
                },
              ]);
            }
            if (terminalActive && tab.claudeTerminal)
              mutations.push({
                type: 'tab.metadata_patched',
                tabId: chatId,
                patch: {
                  claudeTerminal: {
                    ...tab.claudeTerminal,
                    turnState: 'exited',
                  },
                },
              });
            if (tab.autoArchive === true)
              mutations.push({
                type: 'tab.metadata_patched',
                tabId: chatId,
                patch: { autoArchive: null, autoArchiveTurnId: null },
              });
            for (const question of current.tabsFile.pendingQuestions ?? []) {
              if (question.chatId === chatId && question.delivery !== 'async')
                mutations.push({
                  type: 'pending_question.removed',
                  chatId,
                  requestId: question.requestId,
                });
            }
            mutations.push(...settlement.mutations);
          }
          return mutations;
        },
        {
          ...{
            source: 'automation',
            mutationId: `host-reconcile:${state.tabsFile.revision ?? 0}`,
            checkpoint: true,
          },
          chatIds: Array.from(selectedChatIds),
        },
      );
    } catch (error) {
      for (const chatId of Array.from(restartChatIds))
        this.turnHandoff.cancelRestart({ ...scope, chatId });
      throw error;
    }
    for (const chatId of Array.from(restartChatIds)) {
      const target = { ...scope, chatId };
      if (commit.applied)
        this.turnHandoff.restartFromState(
          target,
          commit.state.runtimeByChatId[chatId]?.turn,
        );
      else this.turnHandoff.cancelRestart(target);
    }
    for (const chatId of Array.from(deferredChatIds))
      await this.commitDeferredTurnState({ ...scope, chatId });
    for (const target of Array.from(hydratedTargets.values()))
      queueService.releaseInputOwnership(target);
    return commit.state;
  }

  public subscribe(
    listener: (event: ChatStateChangedEvent) => void,
  ): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private async primaryProtectedCommandResult(
    envelope: ChatCommandEnvelope<ChatCommand>,
    error: unknown,
  ): Promise<ChatCommandResult | undefined> {
    const { isPrimaryChatProtectedError } =
      await import('../bots/primary-chat');
    if (!isPrimaryChatProtectedError(error)) return undefined;
    return commandResult(
      envelope,
      await this.repository.getRevision(envelope),
      'rejected',
      { reason: error.message, refusal: error.refusal },
    );
  }

  private async assertCommandPrimaryTargetsUnprotected(
    envelope: ChatCommandEnvelope<ChatCommand>,
  ): Promise<void> {
    const scope = {
      projectId: envelope.projectId,
      worktreeId: envelope.worktreeId,
    };
    const command = envelope.command;
    switch (command.type) {
      case 'chat.close_tab':
        await this.assertPrimaryTabsUnprotected(
          scope,
          [command.tabId],
          command.mode === 'archive' ? 'archive' : 'close',
        );
        return;
      case 'chat.archive_tab':
        await this.assertPrimaryTabsUnprotected(
          scope,
          [command.tabId],
          'archive',
        );
        return;
      case 'chat.patch_tab_settings':
        if (command.patch.autoArchive === true) {
          await this.assertPrimaryTabsUnprotected(
            scope,
            [command.tabId],
            'auto_archive',
          );
        }
        return;
      default:
        return;
    }
  }

  public async command(
    requested: ChatCommandEnvelope<ChatCommand>,
    options: TrustedChatCommandExecutionOptions = {},
  ): Promise<ChatCommandResult> {
    const retiredReason = retiredChatScopeReason(
      requested.projectId,
      requested.worktreeId,
    );
    if (
      retiredReason !== null &&
      isRetiredScopeRefusedCommand(requested.command, requested)
    ) {
      return commandResult(requested, 0, 'rejected', {
        reason: retiredReason,
      });
    }
    const envelope =
      retiredReason !== null ? withoutReplacementTab(requested) : requested;
    if (
      envelope.command.type === 'chat.patch_tab_settings' &&
      Object.prototype.hasOwnProperty.call(envelope.command.patch, 'role')
    ) {
      return commandResult(
        envelope,
        await this.repository.getRevision(envelope),
        'rejected',
        { reason: 'The Primary chat role is main-owned metadata.' },
      );
    }
    try {
      await this.assertCommandPrimaryTargetsUnprotected(envelope);
    } catch (error) {
      if (error instanceof ChatSendCommitRefusedError) throw error;
      const refusal = await this.primaryProtectedCommandResult(envelope, error);
      if (refusal) return refusal;
      throw error;
    }
    assertWritableScope(envelope.projectId);
    const lifecycleKey = chatScopeLifecycleKey(envelope);
    const isSendCommand = isTurnStartingCommand(envelope.command);
    if (isSendCommand && !this.isScopeDeletionBlocking(lifecycleKey)) {
      return this.runWithScopeActivity(envelope, () =>
        this.commandWithinScopeActivity(envelope, options),
      );
    }
    return this.commandWithinScopeActivity(envelope, options);
  }

  private async commandWithinScopeActivity(
    envelope: ChatCommandEnvelope<ChatCommand>,
    options: TrustedChatCommandExecutionOptions,
  ): Promise<ChatCommandResult> {
    const isSendCommand = isTurnStartingCommand(envelope.command);
    if (
      this.isScopeDeletionBlocking(chatScopeLifecycleKey(envelope)) ||
      (this.deletingScopeIds.has(chatScopeLifecycleKey(envelope)) &&
        !isSendCommand)
    ) {
      return commandResult(
        envelope,
        await this.repository.getRevision(envelope),
        'rejected',
        { reason: 'Chat scope is being deleted' },
      );
    }
    const claimKey = `${envelope.projectId}\u0000${envelope.worktreeId}\u0000${envelope.commandId}`;
    const claimed = this.commandsInFlight.get(claimKey);
    if (claimed) {
      const result = await claimed;
      const applied =
        result.outcome === 'applied' || result.outcome === 'already_applied';
      if (options.portalSend && applied) {
        return this.executeCommandWithDiagnostics(envelope, options);
      }
      const reconcileClose =
        applied && isWorkflowChatScope(envelope.projectId, envelope.worktreeId);
      if (options.onAgentSendAccepted || reconcileClose) {
        const scope = {
          projectId: envelope.projectId,
          worktreeId: envelope.worktreeId,
        };
        const receipt = await this.repository.getReceipt(
          scope,
          envelope.commandId,
        );
        if (reconcileClose) {
          await this.reconcileWorkflowCloseSecrets(scope, receipt);
        }
        if (receipt?.agentSendAcceptance)
          options.onAgentSendAccepted?.(receipt.agentSendAcceptance);
      }
      return result.outcome === 'applied'
        ? { ...result, outcome: 'already_applied' }
        : result;
    }
    const execution = withWorkspaceTargetRuntimeStartReservation(
      envelope.projectId,
      envelope.worktreeId,
      () => this.executeCommandWithDiagnostics(envelope, options),
    );
    this.commandsInFlight.set(claimKey, execution);
    try {
      return await execution;
    } finally {
      if (this.commandsInFlight.get(claimKey) === execution) {
        this.commandsInFlight.delete(claimKey);
      }
    }
  }

  private async executeCommandWithDiagnostics(
    envelope: ChatCommandEnvelope<ChatCommand>,
    options: TrustedChatCommandExecutionOptions,
  ): Promise<ChatCommandResult> {
    try {
      const result = await this.executeCommandWithConflictHandling(
        envelope,
        options,
      );
      if (result.outcome === 'rejected') {
        this.recordCommandFailure(envelope, 'rejected', result.reason);
      }
      return result;
    } catch (error) {
      this.recordCommandFailure(
        envelope,
        'threw',
        error instanceof Error ? error.message : String(error),
      );
      throw error;
    }
  }

  private recordCommandFailure(
    envelope: ChatCommandEnvelope<ChatCommand>,
    outcome: 'rejected' | 'threw',
    reason: string | undefined,
  ): void {
    const command = envelope.command;
    const chatId =
      'chatId' in command
        ? command.chatId
        : 'tabId' in command
          ? command.tabId
          : '';
    try {
      this.recordDiagnostic({
        version: 1,
        timestamp: new Date(this.now()).toISOString(),
        kind: 'chat_command_failed',
        sessionKey: `${envelope.projectId}/${envelope.worktreeId}/${chatId}`,
        projectId: envelope.projectId,
        worktreeId: envelope.worktreeId,
        chatId,
        providerType: 'unknown',
        chatCommandType: command.type,
        chatCommandId: envelope.commandId,
        chatCommandOutcome: outcome,
        ...(reason ? { error: reason } : {}),
      });
    } catch {}
  }

  private async executeCommandWithConflictHandling(
    envelope: ChatCommandEnvelope<ChatCommand>,
    options: TrustedChatCommandExecutionOptions,
  ): Promise<ChatCommandResult> {
    try {
      return await this.executeCommand(envelope, options);
    } catch (error) {
      if (error instanceof ChatSendCommitRefusedError) throw error;
      const refusal = await this.primaryProtectedCommandResult(envelope, error);
      if (refusal) return refusal;
      if (
        error instanceof ChatSendAuthorizationRevokedError ||
        error instanceof LegacyEffortRefusal ||
        error instanceof PersistentSettingsRefusal
      ) {
        return commandResult(
          envelope,
          await this.repository.getRevision(envelope).catch(() => 0),
          'rejected',
          { reason: error.message },
        );
      }
      if (error instanceof ChatStateRevisionConflictError) {
        return commandResult(envelope, error.actualRevision, 'conflict', {
          reason: error.message,
        });
      }
      throw error;
    }
  }

  private async executeCommand(
    envelope: ChatCommandEnvelope<ChatCommand>,
    options: TrustedChatCommandExecutionOptions,
  ): Promise<ChatCommandResult> {
    const scope = {
      projectId: envelope.projectId,
      worktreeId: envelope.worktreeId,
    };
    const receipt = await this.repository.getReceipt(scope, envelope.commandId);
    if (
      receipt?.createRequestFingerprint !== undefined &&
      (envelope.command.type !== 'chat.create_tab' ||
        createTabRequestFingerprint(envelope.command) !==
          receipt.createRequestFingerprint)
    ) {
      return commandResult(
        envelope,
        await this.repository.getRevision(scope),
        'conflict',
        { reason: 'This idempotency key was used with other parameters.' },
      );
    }
    if (receipt?.workflowSteerPending) throw workflowSteerPendingError();
    if (receipt?.retryAttempt !== undefined)
      this.commandAttempts.set(envelope, receipt.retryAttempt);
    else if (
      receipt &&
      receipt.outcome !== 'applied' &&
      receipt.outcome !== 'already_applied'
    )
      return commandResult(envelope, receipt.revision, receipt.outcome, {
        ...(receipt.reason ? { reason: receipt.reason } : {}),
        ...(receipt.entityId ? { entityId: receipt.entityId } : {}),
        ...(receipt.messageId ? { messageId: receipt.messageId } : {}),
      });
    if (options.portalSend) {
      if (
        envelope.origin !== 'portal' ||
        envelope.command.type !== 'chat.send_message' ||
        envelope.command.chatId !== options.portalSend.chatId ||
        envelope.command.userMessageId !== options.portalSend.userMessageId
      ) {
        return commandResult(
          envelope,
          await this.repository.getRevision(scope),
          'rejected',
          {
            reason:
              'The logical portal send identity does not match the command.',
          },
        );
      }
      const probe = await this.getRemoteControlSendReceipt({
        ...scope,
        commandId: envelope.commandId,
        identity: options.portalSend,
      });
      if (probe.outcome === 'matched') {
        return commandResult(
          envelope,
          probe.receipt.revision,
          'already_applied',
          {
            entityId: probe.receipt.entityId,
            messageId: probe.receipt.messageId,
          },
        );
      }
      if (probe.outcome === 'conflict') {
        return commandResult(
          envelope,
          await this.repository.getRevision(scope),
          'rejected',
          { reason: 'The logical portal send payload or target has changed.' },
        );
      }
    }
    if (receipt && receipt.retryAttempt === undefined) {
      await this.reconcileWorkflowCloseSecrets(scope, receipt);
      if (receipt.agentSendAcceptance)
        options.onAgentSendAccepted?.(receipt.agentSendAcceptance);
      return commandResult(envelope, receipt.revision, 'already_applied', {
        ...(receipt.reason ? { reason: receipt.reason } : {}),
        ...(receipt.entityId ? { entityId: receipt.entityId } : {}),
        ...(receipt.messageId ? { messageId: receipt.messageId } : {}),
        ...(receipt.archivedAt ? { archivedAt: receipt.archivedAt } : {}),
      });
    }
    const revision = await this.repository.getRevision(scope);
    const expectedRevision = expectedRevisionForCommand(envelope);
    if (expectedRevision !== undefined && expectedRevision !== revision) {
      return commandResult(envelope, revision, 'conflict', {
        reason: `Expected revision ${expectedRevision}, current revision is ${revision}`,
      });
    }

    switch (envelope.command.type) {
      case 'chat.create_tab':
        return this.createTab(
          scope,
          envelope,
          false,
          options.canCommitCreate,
          options.preserveActiveTab,
          options.prepareCreateTab,
          options.verifyCanCommitCreate,
          options.remoteController === true,
          options.legacyCodexEffort,
          options.beforeCommit,
        );
      case 'chat.create_file_tab':
        return this.createTab(scope, envelope, true);
      case 'chat.activate_tab':
        return this.activateTab(scope, envelope, envelope.command.tabId);
      case 'chat.patch_tab_settings':
        return this.patchTabSettings(
          scope,
          envelope,
          envelope.command,
          options,
        );
      case 'chat.set_model':
        return this.setModel(scope, envelope, options);
      case 'chat.set_approval_mode':
        return this.setApprovalMode(scope, envelope, envelope.command);
      case 'chat.mark_read': {
        const seen = {
          marker: envelope.command.attentionVersion,
          transcript: envelope.command.transcriptRevision,
        };
        return this.patchWholeTab(
          scope,
          envelope,
          envelope.command.chatId,
          (tab) => {
            assertAcknowledgementSawMarker(tab, seen);
            return { ...tab, unread: false, unreadMarkedManually: undefined };
          },
          settingsCommitGuard(options),
        );
      }
      case 'chat.mark_unread': {
        const manual = envelope.command.manual === true;
        return this.patchWholeTab(
          scope,
          envelope,
          envelope.command.chatId,
          (tab) =>
            raiseMarker({
              ...tab,
              unread: true,
              unreadMarkedManually: manual ? true : undefined,
              attentionDismissedAt: undefined,
            }),
          settingsCommitGuard(options),
        );
      }
      case 'chat.dismiss_attention': {
        const seen = {
          marker: envelope.command.attentionVersion,
          transcript: envelope.command.transcriptRevision,
        };
        return this.patchWholeTab(
          scope,
          envelope,
          envelope.command.chatId,
          (tab) => {
            assertAcknowledgementSawMarker(tab, seen);
            return { ...tab, attentionDismissedAt: this.now() };
          },
          settingsCommitGuard(options),
        );
      }
      case 'chat.send_message':
        return this.sendMessage(scope, envelope, options);
      case 'chat.edit_queued_message':
      case 'chat.move_queued_message':
      case 'chat.cancel_queued_message':
      case 'chat.steer_queued_message':
      case 'chat.force_queued_message':
      case 'chat.set_queued_message_edit_lock':
        return this.queueCommand(scope, envelope, options);
      case 'chat.input_delivery_action':
      case 'chat.commit_terminal_initial_prompt':
      case 'chat.close_tabs':
      case 'chat.restore_archive':
      case 'chat.mark_archive_read':
      case 'chat.mark_all_archives_read':
      case 'chat.fork_tab':
      case 'chat.reset_to_point':
      case 'chat.import_session':
      case 'chat.reject_plan_implementation_delivery':
      case 'chat.reorder_tabs':
      case 'chat.set_scheduled_send_draft':
        throw chatStateConstructionRefusal();
      case 'chat.answer_question':
        return this.answerQuestion(scope, envelope, false, options);
      case 'chat.dismiss_question':
        return this.answerQuestion(scope, envelope, true, options);
      case 'chat.close_tab':
        return this.closeTab(
          scope,
          envelope,
          envelope.command.tabId,
          envelope.command.mode,
          options.canCommitCreate,
          options.remoteController === true,
          options.beforeCommit,
        );
      case 'chat.archive_tab':
        return this.closeTab(
          scope,
          envelope,
          envelope.command.tabId,
          'archive',
        );
    }
  }

  private recordCanonicalAdmissionRejection(
    input: ProviderEventInput,
    reason: string,
    ownerTurnUserMessageId?: string,
  ): void {
    const data = isRecord(input.data) ? input.data : undefined;
    const eventTurnUserMessageId =
      typeof data?.canopy_turn_user_message_id === 'string'
        ? data.canopy_turn_user_message_id
        : input.turnUserMessageId;
    const turnUserMessageId =
      ownerTurnUserMessageId &&
      ownerTurnUserMessageId !== eventTurnUserMessageId
        ? ownerTurnUserMessageId
        : undefined;
    try {
      this.recordDiagnostic(
        chatEventDroppedDiagnostic({
          projectId: input.projectId,
          worktreeId: input.worktreeId,
          chatId: input.chatId,
          ...(input.providerType ? { providerType: input.providerType } : {}),
          gate: 'canonical_admission_rejected',
          reason,
          data: input.data,
          ...(turnUserMessageId ? { turnUserMessageId } : {}),
        }),
      );
    } catch {}
  }

  public stageVisual(
    scope: ChatScopeKey,
    target: VisualStagingTarget,
    document: StageVisualDocument,
  ): Promise<VisualStagingSidecar> {
    return this.repository.stageVisual(scope, target, document);
  }

  public async ingestProviderEvent(
    input: ProviderEventInput,
  ): Promise<boolean> {
    return (await this.ingestProviderEventWithOutcome(input)) === 'applied';
  }

  public async ingestProviderEventWithOutcome(
    input: ProviderEventInput,
  ): Promise<ProviderEventIngestOutcome> {
    return (await this.ingestProviderEventWithResult(input)).outcome;
  }

  public async ingestProviderEventWithResult(
    providerInput: ProviderEventInput,
  ): Promise<ProviderEventIngestResult> {
    recordProviderEventIngested();
    const input = withCardOnlyDelegation(providerInput);
    if (isSetAutoArchiveRequestedEventData(input.data)) {
      try {
        await this.assertPrimaryTabsUnprotected(
          input,
          [input.chatId],
          'auto_archive',
        );
      } catch (error) {
        const { isPrimaryChatProtectedError } =
          await import('../bots/primary-chat');
        if (!isPrimaryChatProtectedError(error)) throw error;
        const warningKey = JSON.stringify([
          input.projectId,
          input.worktreeId,
          input.chatId,
        ]);
        if (!this.protectedPrimaryAutoArchiveWarnings.has(warningKey)) {
          this.protectedPrimaryAutoArchiveWarnings.add(warningKey);
          logMainProcessWarn(
            `[chat-state] Ignored provider auto-archive request for protected Primary chat ${input.projectId}/${input.worktreeId}/${input.chatId}.`,
          );
        }
        return { outcome: 'not-applied' };
      }
    }
    const providerRunClassification = classifyProviderRunEvent(input.data, {
      projectId: input.projectId,
      worktreeId: input.worktreeId,
      chatId: input.chatId,
    });
    if (providerRunClassification.kind === 'reject') {
      this.recordCanonicalAdmissionRejection(
        input,
        providerRunClassification.reason,
      );
      return { outcome: 'not-applied' };
    }
    if (isRecord(input.data) && input.data.type === 'canopy_input_delivery') {
      this.recordCanonicalAdmissionRejection(
        input,
        'input_delivery_not_observed',
      );
      return {
        outcome: 'not-applied',
        ...(input.data.phase === 'picked-up' && input.data.startsTurn === true
          ? { pickup: 'rejected' }
          : {}),
      };
    }
    const data = isRecord(input.data) ? input.data : {};
    const delegation =
      data.type === 'canopy_delegation' && isRecord(data.delegation)
        ? data.delegation
        : undefined;
    const streamDelegation =
      delegation?.transcriptStore === DELEGATION_TRANSCRIPT_CHAT_STREAM;
    const messageAnchor =
      providerRunClassification.kind === 'transcript_only' &&
      providerRunClassification.run.item
        ? {
            messageId: `codex-${providerRunClassification.run.item.id}`,
            fallbackMessageId:
              providerRunClassification.run.executionUserMessageId,
          }
        : delegation &&
            typeof delegation.delegationId === 'string' &&
            typeof delegation.runGeneration === 'number' &&
            Number.isSafeInteger(delegation.runGeneration) &&
            delegation.runGeneration >= 1 &&
            typeof delegation.parentTurnId === 'string'
          ? {
              messageId: `delegated-agent-${delegation.delegationId}${delegation.runGeneration > 1 ? `-run-${delegation.runGeneration}` : ''}`,
              ...(streamDelegation
                ? {}
                : { fallbackMessageId: delegation.parentTurnId }),
              ...(!streamDelegation && delegation.runGeneration > 1
                ? {
                    previousRunMessageId: `delegated-agent-${delegation.delegationId}${delegation.runGeneration > 2 ? `-run-${delegation.runGeneration - 1}` : ''}`,
                  }
                : {}),
            }
          : undefined;
    const checkpoint =
      isRecord(input.data) &&
      (isTerminalChatEventData(input.data) ||
        input.data.type === CANOPY_USER_PROMPT_ACCEPTED_EVENT_TYPE);
    const refreshCapabilities =
      (data.type === 'system' && data.subtype === 'init') ||
      data.type === 'result' ||
      data.type === 'canopy_user_prompt' ||
      data.type === CANOPY_USER_PROMPT_ACCEPTED_EVENT_TYPE ||
      (data.type === 'codex' &&
        isRecord(data.event) &&
        ['turn.started', 'turn.completed', 'turn.failed'].includes(
          String(data.event.type),
        ));
    const scope = {
      projectId: input.projectId,
      worktreeId: input.worktreeId,
    };
    let fullTranscript = false;
    let mutationId = eventMutationId(input);
    let returnedPrompt: { userMessageId: string; revision: number } | undefined;
    const duplicatePrompt =
      data.type === 'canopy_user_prompt' &&
      (await this.repository.hasMutation(scope, mutationId));
    if (
      duplicatePrompt &&
      input.turnUserMessageId &&
      mutationId === `${input.chatId}:${input.turnUserMessageId}:user-prompt`
    ) {
      const id = input.turnUserMessageId;
      const snapshot = await this.repository.getState(scope, {
        chatIds: [input.chatId],
      });
      const revision = returnedPromptRevision(
        snapshot.runtimeByChatId[input.chatId]?.queuedMessages,
        id,
      );
      if (
        revision !== undefined &&
        (await this.repository.locateMessage(scope, input.chatId, id)) ===
          'missing' &&
        !(await this.repository.hasMutation(
          scope,
          `${input.chatId}:${id}:accepted`,
        ))
      ) {
        returnedPrompt = { userMessageId: id, revision };
        mutationId += `:returned:${revision}`;
      }
    }
    if (data.type === 'canopy_user_prompt' && !duplicatePrompt) {
      const promptMessageId = data.canopy_turn_user_message_id;
      if (typeof promptMessageId === 'string') {
        const location = await this.repository.locateMessage(
          scope,
          input.chatId,
          promptMessageId,
        );
        if (typeof location === 'object' && !location.last) {
          fullTranscript = true;
        } else if (location === 'active') {
          const snapshot = await this.repository.getState(scope, {
            chatIds: [input.chatId],
          });
          const tab = snapshot.tabsFile.tabs.find(
            (candidate) => candidate.id === input.chatId,
          );
          const promptIndex =
            tab?.messages.findIndex(
              (message) => message.id === promptMessageId,
            ) ?? -1;
          fullTranscript =
            promptIndex >= 0 && promptIndex < (tab?.messages.length ?? 0) - 1;
        }
      }
    }
    const acceptance = readStagedAcceptance(data);
    const stagesPrompt =
      acceptance?.prompt !== undefined &&
      (await this.repository.locateMessage(
        scope,
        input.chatId,
        acceptance.userMessageId,
      )) === 'missing';
    let newChatStartedAt: string | undefined;
    const capabilities = refreshCapabilities
      ? liveSteeringCapabilities(input)
      : undefined;
    let emptyCompletionDiagnostic: SessionDiagnosticRecord | undefined;
    let activityOnly = false;
    let canonicalAdmissionRejectionReason: string | undefined;
    let canonicalAdmissionOwnerTurnUserMessageId: string | undefined;
    let rootTerminalTurnId: string | undefined;
    let terminalAttributionAmbiguous = false;
    let abandonedTurns: string[] = [];
    let admissionTools: ToolOccurrenceAdmission[] = [];
    let admissionLimited = false;
    let stagedStop: ChatTurnStopStage | undefined;
    let commit: ChatStateCommit;
    try {
      commit = await this.transactWithTurnHandoff(
        input,
        async (current, _revision, context) => {
          newChatStartedAt = undefined;
          if (
            returnedPrompt &&
            returnedPromptRevision(
              current.runtimeByChatId[input.chatId]?.queuedMessages,
              returnedPrompt.userMessageId,
            ) !== returnedPrompt.revision
          )
            return [];
          const promptReduction =
            acceptance?.prompt !== undefined &&
            stagesPrompt &&
            !current.tabsFile.tabs
              .find((tab) => tab.id === input.chatId)
              ?.messages.some(({ id }) => id === acceptance.userMessageId)
              ? await reduceProviderEvent(
                  current,
                  { ...input, data: acceptance.prompt },
                  `${input.chatId}:${acceptance.userMessageId}:user-prompt`,
                  false,
                  refreshCapabilities,
                  capabilities,
                  undefined,
                  false,
                  context,
                  this.providerEventTurnPort,
                  () => undefined,
                )
              : undefined;
          const base = promptReduction
            ? promptReduction.mutations.reduce(applyMutation, current)
            : current;
          const reduction = await reduceProviderEvent(
            base,
            acceptance ? { ...input, data: acceptance.data } : input,
            mutationId,
            checkpoint,
            refreshCapabilities,
            capabilities,
            messageAnchor,
            streamDelegation,
            context,
            this.providerEventTurnPort,
            (stage) => {
              stagedStop = stage;
            },
          );
          activityOnly = reduction.activityOnly;
          admissionTools = reduction.admissionTools;
          admissionLimited = reduction.admissionLimited;
          canonicalAdmissionRejectionReason =
            reduction.canonicalAdmissionRejectionReason;
          canonicalAdmissionOwnerTurnUserMessageId =
            reduction.canonicalAdmissionOwnerTurnUserMessageId;
          emptyCompletionDiagnostic = reduction.emptyCompletionDiagnostic;
          rootTerminalTurnId = reduction.rootTerminalTurnId;
          terminalAttributionAmbiguous =
            reduction.terminalAttributionAmbiguous === true;
          abandonedTurns = [
            ...new Set([
              ...(promptReduction?.abandonedTurns ?? []),
              ...(reduction.abandonedTurns ?? []),
            ]),
          ];
          const mutations = [
            ...(promptReduction?.mutations ?? []),
            ...reduction.mutations,
          ];
          const acceptedTab =
            acceptance?.claimsChatStart || acceptance?.defersChatStart
              ? reduction.mutations
                  .reduce(applyMutation, base)
                  .tabsFile.tabs.find((tab) => tab.id === input.chatId)
              : undefined;
          if (
            acceptance &&
            mutations.length > 0 &&
            acceptedTab &&
            startsTrackedChat(acceptedTab, acceptance.userMessageId)
          ) {
            if (acceptance.defersChatStart) {
              mutations.push({
                type: 'tab.metadata_patched',
                tabId: acceptedTab.id,
                patch: { newChatStartedWatcherPending: true },
              });
              return mutations;
            }
            newChatStartedAt = new Date(this.now()).toISOString();
            mutations.push({
              type: 'tab.metadata_patched',
              tabId: acceptedTab.id,
              patch: {
                newChatStartedWatcherPending: null,
                newChatStartedWatcherFiredAt: newChatStartedAt,
              },
            });
          }
          return mutations;
        },
        {
          ...{
            source: input.source ?? 'provider',
            mutationId,
            checkpoint,
          },
          ...(input.commandResult
            ? { commandResult: input.commandResult }
            : {}),
          chatIds: [input.chatId],
          fullTranscript,
          ...(fullTranscript ? { rewriteReason: 'prompt_relocation' } : {}),
          ...(streamDelegation ? { rawStreamCards: true } : {}),
          ...(messageAnchor ? { messageAnchor } : {}),
          ...(input.onCommitQueued ? { onQueued: input.onCommitQueued } : {}),
          ...(input.beforePublish
            ? { beforePublish: input.beforePublish }
            : {}),
        },
        isNativeVisualToolResultEvent(input)
          ? {
              resolveToolKey: visualResolverForEvent(
                input,
                this.claudeToolNames,
                this.codexToolNames,
                this.cursorToolUse,
              ),
            }
          : undefined,
        input.explicitStop !== undefined,
        () => stagedStop,
      );
    } finally {
      if (stagedStop) this.turnHandoff.discardStop(stagedStop);
    }
    const cancellation = input.explicitStop
      ? this.committedCancellation(commit, input, input.explicitStop)
      : undefined;
    if (rootTerminalTurnId !== undefined) {
      const key = JSON.stringify([
        input.projectId,
        input.worktreeId,
        input.chatId,
      ]);
      const reduced = this.reducedRootTerminals.get(key) ?? new Set<string>();
      reduced.add(rootTerminalTurnId);
      this.reducedRootTerminals.set(key, reduced);
    }
    if (commit.applied && terminalAttributionAmbiguous)
      logMainProcessWarn('[chat-state] Root terminal attribution ambiguous', {
        projectId: input.projectId,
        worktreeId: input.worktreeId,
        chatId: input.chatId,
        mutationId,
      });
    if (commit.applied && emptyCompletionDiagnostic) {
      try {
        this.recordDiagnostic(emptyCompletionDiagnostic);
      } catch {}
    }
    if (!commit.applied && canonicalAdmissionRejectionReason !== undefined) {
      this.recordCanonicalAdmissionRejection(
        input,
        canonicalAdmissionRejectionReason,
        canonicalAdmissionOwnerTurnUserMessageId,
      );
    }
    if (commit.applied) {
      recordProviderEventApplied();
      if (admissionLimited) {
        try {
          logMainProcessWarn('Provider event admission mapping limit reached');
        } catch {}
      }
      if (delegation) recordDelegationSnapshot('admitted', delegation);
      for (const userMessageId of abandonedTurns) {
        this.deliverUnacceptedTurnEnd(
          { projectId: input.projectId, worktreeId: input.worktreeId },
          { chatId: input.chatId, userMessageId },
          'cancelled',
          'Interrupted by an app restart and not resumed.',
          { canopy_turn_abandoned: true },
        );
      }
      return {
        outcome: 'applied',
        ...(cancellation ? { cancellation } : {}),
        ...(newChatStartedAt ? { newChatStartedAt } : {}),
        ...(admissionTools.length > 0
          ? {
              admission: {
                projectId: input.projectId,
                worktreeId: input.worktreeId,
                chatId: input.chatId,
                mutationId,
                ...(input.turnUserMessageId !== undefined
                  ? { turnUserMessageId: input.turnUserMessageId }
                  : {}),
                revision: commit.revision,
                tools: isNativeVisualToolResultEvent(input)
                  ? withCommittedToolVisuals(
                      admissionTools,
                      input.chatId,
                      commit.record.mutations,
                    )
                  : admissionTools,
              },
            }
          : {}),
      };
    }
    return {
      outcome: activityOnly ? 'activity-only' : 'not-applied',
      ...(cancellation ? { cancellation } : {}),
    };
  }

  public async commitTransientRetryState(
    target: { projectId: string; worktreeId: string; chatId: string },
    state: ChatTransientRetryRuntime | null,
  ): Promise<void> {
    await this.repository.transactWith(
      { projectId: target.projectId, worktreeId: target.worktreeId },
      (current) => {
        if (!current.tabsFile.tabs.some((tab) => tab.id === target.chatId))
          return [];
        const runtime = current.runtimeByChatId[target.chatId];
        if (sameTransientRetry(runtime?.transientRetry, state)) return [];
        const { transientRetry: _stored, ...rest } = runtime ?? {
          status: 'idle' as const,
          queuedMessageIds: [],
        };
        void _stored;
        return [
          {
            type: 'runtime.patched' as const,
            chatId: target.chatId,
            runtime: state ? { ...rest, transientRetry: state } : rest,
          },
        ];
      },
      { source: 'automation', chatIds: [target.chatId] },
    );
  }

  public async clearStaleTransientRetryRuntime(
    scope: ChatScopeKey,
  ): Promise<void> {
    const state = await this.repository.getState(scope);
    const stored = state.tabsFile.tabs.filter(
      (tab) => state.runtimeByChatId[tab.id]?.transientRetry !== undefined,
    );
    if (stored.length === 0) return;
    for (const tab of stored) {
      const value = state.runtimeByChatId[tab.id]?.transientRetry;
      if (
        isTransientRetryStateEventData({
          type: TRANSIENT_RETRY_STATE_EVENT_TYPE,
          ...value,
        }) &&
        transientRetryLiveness({ ...scope, chatId: tab.id })
      )
        continue;
      await this.commitTransientRetryState({ ...scope, chatId: tab.id }, null);
    }
  }

  public async upsertPendingQuestion(
    scope: ChatScopeKey,
    question: PersistedPendingQuestion,
    beforePublish?: () => void,
  ): Promise<void> {
    await this.transactWithTurnHandoff(
      scope,
      (current) => [
        { type: 'pending_question.upserted', question },
        {
          type: 'runtime.patched',
          chatId: question.chatId,
          runtime: {
            ...(current.runtimeByChatId[question.chatId] ?? {
              queuedMessageIds: [],
            }),
            status: 'awaiting_input',
            lastActivityAt: this.now(),
          },
        },
      ],
      {
        source: 'provider',
        mutationId: `question:${question.requestId}`,
        chatIds: [question.chatId],
        ...(beforePublish ? { beforePublish } : {}),
      },
    );
    this.pendingQuestionScopes.set(question.requestId, {
      ...scope,
      chatId: question.chatId,
    });
  }

  public async consumePendingQuestion(
    scope: ChatScopeKey,
    chatId: string,
    requestId: string,
  ): Promise<void> {
    const state = await this.repository.getState(scope);
    const question = (state.tabsFile.pendingQuestions ?? []).find(
      (candidate) =>
        candidate.requestId === requestId && candidate.chatId === chatId,
    );
    if (!question) {
      this.observeTurnPause({
        ...scope,
        chatId,
        type: 'PauseClosed',
        ownerKind: 'question',
        ownerId: requestId,
        atMs: this.now(),
      });
      const pause = await this.turnHandoff.prepare({ ...scope, chatId });
      if (pause) {
        await this.transactWithTurnHandoff(scope, () => [], {
          source: 'provider',
          mutationId: `question-pause-close:${chatId}:${requestId}:${pause.generation}`,
          chatIds: [chatId],
        });
      }
      this.pendingQuestionScopes.delete(requestId);
      forgetPendingRequest(requestId);
      clearAskUserRequestCancellation(requestId);
      return;
    }
    if (question.delivery !== 'async') {
      this.observeTurnPause({
        ...scope,
        chatId,
        type: 'PauseClosed',
        ownerKind: 'question',
        ownerId: requestId,
        atMs: this.now(),
      });
    }
    await this.transactWithTurnHandoff(
      scope,
      (current) => {
        const runtime = current.runtimeByChatId[chatId] ?? {
          status: 'streaming' as const,
          queuedMessageIds: [],
        };
        const stillWaiting = (current.tabsFile.pendingQuestions ?? []).some(
          (other) =>
            other.chatId === chatId &&
            other.requestId !== requestId &&
            other.delivery !== 'async' &&
            other.answeredAt === undefined &&
            !isOrphanedSecretRequest(other),
        );
        return [
          ...(question.answeredAt === undefined
            ? [{ type: 'pending_question.removed', requestId, chatId } as const]
            : []),
          {
            type: 'runtime.patched',
            chatId,
            runtime: {
              ...runtime,
              status:
                runtime.status === 'awaiting_input' && !stillWaiting
                  ? 'streaming'
                  : runtime.status,
              lastActivityAt: this.now(),
            },
          },
        ];
      },
      {
        source: 'provider',
        mutationId: `question-consumed:${requestId}`,
        chatIds: [chatId],
      },
    );
    this.pendingQuestionScopes.delete(requestId);
    forgetPendingRequest(requestId);
  }

  public getPendingQuestionScope(
    requestId: string,
  ): (ChatScopeKey & { chatId: string }) | undefined {
    const scope = this.pendingQuestionScopes.get(requestId);
    return scope && { ...scope };
  }

  public async cancelRetainedTerminalAgentInput(
    target: ChatScopeKey & { chatId: string },
    entryId: string,
    guard?: ChatQueueEntryGuard,
    canCommit?: ChatPairingCheck,
  ): Promise<'applied' | 'not_found' | 'conflict'> {
    assertChatPairingAuthorized(canCommit);
    let outcome: 'applied' | 'not_found' | 'conflict' = 'not_found';
    let endedTurn = false;
    const commit = await this.repository.transactWith(
      target,
      (current) => {
        outcome = 'not_found';
        endedTurn = false;
        const tab = current.tabsFile.tabs.find(
          (candidate) => candidate.id === target.chatId,
        );
        if (!tab || !isInputLedger(tab.inputDelivery)) return [];
        const row = tab.inputDelivery.rows.find(
          (candidate) =>
            candidate.id === entryId &&
            candidate.attempts.some(
              (attempt) => attempt.generation === 'managed-terminal',
            ),
        );
        const existingMessage = tab.messages.find(
          (message) => message.id === entryId,
        );
        const agentInput =
          row?.payload.agentSenderProvenance &&
          row.payload.userMessageId === row.id;
        const nativelyDelivered =
          row?.state === 'cancelled' &&
          row.reason === 'Superseded by native delivery' &&
          (existingMessage !== undefined ||
            current.runtimeByChatId[target.chatId]?.activeTurn
              ?.userMessageId === entryId);
        const delivered = agentInput
          ? nativelyDelivered ||
            row.attempts.some(
              (attempt) =>
                attempt.id === row.currentAttemptId &&
                attempt.generation === 'managed-terminal' &&
                attempt.pickedUpAt !== undefined,
            )
          : existingMessage !== undefined;
        if (
          !row ||
          delivered ||
          (row.state === 'cancelled' &&
            row.reason !== 'Superseded by native delivery') ||
          row.state === 'picked-up'
        )
          return [];
        if (guard?.entryRevision !== undefined) {
          outcome = 'conflict';
          return [];
        }
        const now = this.now();
        outcome = 'applied';
        const mutations: ChatCoreMutation[] = [
          {
            type: 'tab.metadata_patched',
            tabId: tab.id,
            patch: {
              inputDelivery: {
                ...tab.inputDelivery,
                rows: tab.inputDelivery.rows.map((candidate) =>
                  candidate.id === row.id
                    ? {
                        ...candidate,
                        revision: candidate.revision + 1,
                        state: 'cancelled',
                        reason: 'Cancelled before delivery',
                        attempts: candidate.attempts.map((attempt) =>
                          attempt.generation === 'managed-terminal'
                            ? {
                                ...attempt,
                                withdrawnAt: attempt.withdrawnAt ?? now,
                                turnOutcome: 'cancelled',
                                turnSettledAt: now,
                              }
                            : attempt,
                        ),
                      }
                    : candidate,
                ),
              },
            },
          },
        ];
        if (agentInput && existingMessage) {
          mutations.push({
            type: 'message.removed',
            chatId: tab.id,
            messageId: entryId,
          });
        }
        if (
          tab.turnEnds?.[entryId] === undefined &&
          tab.unacceptedTurnEnds?.[entryId] === undefined
        ) {
          mutations.push(
            recordUnacceptedTurnEnd(tab, entryId, 'cancelled', this.now()),
          );
          endedTurn = true;
        }
        return mutations;
      },
      {
        source: 'renderer-command',
        chatIds: [target.chatId],
        ...(canCommit
          ? {
              beforePublish: (): void => assertChatPairingAuthorized(canCommit),
            }
          : {}),
      },
    );
    if (endedTurn && commit.applied)
      this.deliverUnacceptedTurnEnd(
        target,
        { chatId: target.chatId, userMessageId: entryId },
        'cancelled',
        'Cancelled',
      );
    return outcome;
  }

  public async editRetainedTerminalAgentInput(
    request: ChatQueueEditRequest,
    guard?: ChatQueueEntryGuard,
    canCommit?: ChatPairingCheck,
    remoteEdit = false,
  ): Promise<'applied' | 'not_found' | 'conflict'> {
    assertChatPairingAuthorized(canCommit);
    assertUntrustedChatInput(request);
    validateId(request.projectId, 'projectId');
    validateId(request.worktreeId, 'worktreeId');
    validateId(request.chatId, 'chatId');
    validateId(request.entryId, 'entryId');
    if (typeof request.text !== 'string')
      throw new Error('Queued message text must be a string.');
    let outcome: 'applied' | 'not_found' | 'conflict' = 'not_found';
    await this.repository.transactWith(
      request,
      (current) => {
        const ownerTab = current.tabsFile.tabs.find(
          (candidate) =>
            isInputLedger(candidate.inputDelivery) &&
            candidate.inputDelivery.rows.some(
              (row) =>
                row.id === request.entryId &&
                row.attempts.some(
                  (attempt) => attempt.generation === 'managed-terminal',
                ),
            ),
        );
        if (!ownerTab) return [];
        const tab = ownerTab.id === request.chatId ? ownerTab : undefined;
        const payload = tab
          ? retainedTerminalAgentInput(tab, request.entryId)
          : undefined;
        const row =
          tab && isInputLedger(tab.inputDelivery)
            ? tab.inputDelivery.rows.find(
                (candidate) => candidate.id === request.entryId,
              )
            : undefined;
        const existingMessage = tab?.messages.find(
          (message) => message.id === request.entryId,
        );
        const agentInput =
          row?.payload.agentSenderProvenance &&
          row.payload.userMessageId === row.id;
        const delivered = agentInput
          ? row.state === 'picked-up' ||
            row.attempts.some(
              (attempt) =>
                attempt.id === row.currentAttemptId &&
                attempt.generation === 'managed-terminal' &&
                attempt.pickedUpAt !== undefined,
            )
          : existingMessage !== undefined;
        if (
          !tab ||
          tab.readOnly ||
          !payload ||
          !isInputLedger(tab.inputDelivery) ||
          delivered ||
          payload.projectId !== request.projectId ||
          payload.worktreeId !== request.worktreeId
        ) {
          throw new Error(
            'The retained terminal agent input is no longer editable.',
          );
        }
        if (remoteEdit) throw remoteEditRefused();
        if (guard?.entryRevision !== undefined) {
          outcome = 'conflict';
          return [];
        }
        outcome = 'applied';
        const editedPayload: ChatSendMessageRequest = {
          ...payload,
          text: request.text,
          fileReferences: request.fileReferences,
          attachmentPaths: request.attachmentPaths,
          attachmentPromptContexts: request.attachmentPromptContexts,
          ...(request.inputMode ? { inputMode: request.inputMode } : {}),
        };
        const mutations: ChatCoreMutation[] = [
          {
            type: 'tab.metadata_patched',
            tabId: tab.id,
            patch: {
              inputDelivery: {
                ...tab.inputDelivery,
                rows: tab.inputDelivery.rows.map((row) =>
                  row.id === request.entryId
                    ? {
                        ...row,
                        revision: row.revision + 1,
                        text: request.text,
                        payload: editedPayload,
                      }
                    : row,
                ),
              },
            },
          },
        ];
        if (agentInput && existingMessage) {
          mutations.push({
            type: 'message.upserted',
            chatId: tab.id,
            message: restoreUserMessage(editedPayload, existingMessage),
          });
        }
        return mutations;
      },
      {
        source: 'renderer-command',
        chatIds: [request.chatId],
        ...(canCommit || guard?.beforeEdit
          ? {
              beforePublish: (): void => {
                assertChatPairingAuthorized(canCommit);
                guard?.beforeEdit?.();
              },
            }
          : {}),
      },
    );
    return outcome;
  }

  public async reconcileHostQueue(
    scope: ChatScopeKey & { chatId: string },
    queuedMessageIds: readonly string[],
    turnActive: boolean,
    mutation?: ChatQueuePersistenceMutation,
    queuedMessages?: readonly PersistedHostQueuedMessage[],
    activeTurnUserMessageId?: string,
    inFlight?: PersistedHostQueuedMessage,
    write?: ChatQueuePersistenceWrite,
  ): Promise<void> {
    const loaded = await this.repository.getState(scope, {
      chatIds: [scope.chatId],
    });
    if (write) await write.after;
    const pending = pendingWindowMessage();
    const beforePublish =
      pending !== undefined &&
      (pending === activeTurnUserMessageId ||
        queuedMessages?.some((row) => row.request.userMessageId === pending))
        ? (): void => {
            write?.beforePublish?.();
            checkWindowSend(pending, true);
          }
        : write?.beforePublish;
    const setupEnds: UnacceptedTurnEnd[] =
      mutation?.type === 'end-setup-held'
        ? mutation.requests.map((request) => ({
            userMessageId: request.userMessageId,
            startedAt: this.now(),
            outcome: mutation.outcome,
            reason: WORKTREE_SETUP_FAILED,
          }))
        : [];
    const deliverSetupEnds = (): void => {
      for (const end of setupEnds) {
        this.deliverUnacceptedTurnEnd(
          scope,
          { chatId: scope.chatId, userMessageId: end.userMessageId },
          end.outcome,
          end.reason,
        );
      }
    };
    if (
      !loaded.tabsFile.tabs.some(
        (candidate) =>
          candidate.id === scope.chatId && candidate.kind !== 'file',
      )
    ) {
      beforePublish?.();
      if (mutation?.type === 'cancel') {
        this.deliverUnacceptedTurnEnd(
          scope,
          {
            chatId: scope.chatId,
            userMessageId: mutation.request.userMessageId,
          },
          ...cancelledTurnEnd(mutation),
        );
      }
      deliverSetupEnds();
      return;
    }
    let settledAgentInputEnd = false;
    let carriedRows: ReturnType<ReturnedPromptMarks['carry']> | undefined;
    const commit = await this.repository.transactWith(
      scope,
      (current, baseRevision) => {
        settledAgentInputEnd = false;
        const previous = current.runtimeByChatId[scope.chatId] ?? {
          status: 'idle' as const,
          queuedMessageIds: [],
        };
        const tab = current.tabsFile.tabs.find(
          (candidate) => candidate.id === scope.chatId,
        );
        if (
          (mutation?.type === 'force' || mutation?.type === 'restore-input') &&
          mutation.request.legacyCodexEffort &&
          (hasPersistentEffort(tab) ||
            hasPersistentEffort(mutation.request) ||
            hasPersistentEffort(mutation.request.turnOverride))
        )
          throw new LegacyEffortRefusal();
        const keepInFlight =
          inFlight !== undefined &&
          !queuedMessageIds.includes(inFlight.id) &&
          !tab?.messages.some(
            (message) => message.id === inFlight.request.userMessageId,
          ) &&
          !(
            mutation?.type === 'cancel' &&
            mutation.request.userMessageId === inFlight.request.userMessageId
          );
        const dispatchingInFlight =
          keepInFlight &&
          turnActive &&
          inFlight !== undefined &&
          activeTurnUserMessageId === inFlight.request.userMessageId;
        const previousDispatchingRow = previous.queuedMessages?.find(
          (message) =>
            message.dispatching === true &&
            message.request.userMessageId ===
              previous.activeTurn?.userMessageId,
        );
        const canStartQueuedDispatch =
          previous.status === 'idle' ||
          previous.status === 'queued' ||
          previous.status === 'completed' ||
          previous.status === 'cancelled' ||
          previous.status === 'interrupted' ||
          previous.status === 'failed';
        const installsDispatchStarting =
          dispatchingInFlight && canStartQueuedDispatch;
        const takenByClaims = queueCopiesTakenByClaims(
          tab?.inputDelivery,
          mutation?.type === 'restore-input'
            ? { rowId: mutation.rowId, steerAttemptId: mutation.steerAttemptId }
            : undefined,
        );
        const nextQueuedMessageIds = queuedMessageIds.filter(
          (id) => !takenByClaims.has(id),
        );
        const nextQueuedMessages = (queuedMessages ?? []).filter(
          (message) => !takenByClaims.has(message.id),
        );
        if (keepInFlight && inFlight)
          nextQueuedMessages.unshift({ ...inFlight, dispatching: true });
        const representedUserMessageIds = new Set(
          nextQueuedMessages.map((message) => message.request.userMessageId),
        );
        if (
          turnActive &&
          activeTurnUserMessageId !== undefined &&
          previousDispatchingRow?.request.userMessageId ===
            activeTurnUserMessageId &&
          !representedUserMessageIds.has(
            previousDispatchingRow.request.userMessageId,
          ) &&
          !tab?.messages.some(
            (message) =>
              message.id === previousDispatchingRow.request.userMessageId,
          )
        ) {
          nextQueuedMessages.unshift(previousDispatchingRow);
          representedUserMessageIds.add(
            previousDispatchingRow.request.userMessageId,
          );
        }
        const retiredCancelUserMessageId =
          mutation?.type === 'cancel' &&
          retiredChatScopeReason(scope.projectId, scope.worktreeId) !== null
            ? mutation.request.userMessageId
            : undefined;
        for (const message of previous.queuedMessages ?? []) {
          if (
            message.admitting !== true ||
            message.request.userMessageId === retiredCancelUserMessageId ||
            representedUserMessageIds.has(message.request.userMessageId) ||
            tab?.messages.some(
              (row) => row.id === message.request.userMessageId,
            )
          )
            continue;
          nextQueuedMessages.push(message);
          representedUserMessageIds.add(message.request.userMessageId);
        }
        const dispatchedUserMessageId = previous.activeTurn?.userMessageId;
        const dispatchRowReturnedToQueue =
          dispatchedUserMessageId !== undefined &&
          nextQueuedMessages.some(
            (message) =>
              message.request.userMessageId === dispatchedUserMessageId,
          );
        const returnedPromptId =
          mutation?.type === 'return-prompt' &&
          previous.status === 'starting' &&
          dispatchedUserMessageId === mutation.request.userMessageId &&
          dispatchRowReturnedToQueue &&
          tab?.lastAcceptedUserMessageId !== dispatchedUserMessageId &&
          tab?.messages.some(
            (message) =>
              message.id === dispatchedUserMessageId && message.role === 'user',
          )
            ? dispatchedUserMessageId
            : undefined;
        const restoredInput =
          mutation?.type === 'restore-input' &&
          isInputLedger(tab?.inputDelivery)
            ? tab.inputDelivery.rows.find((row) => row.id === mutation.rowId)
            : undefined;
        carriedRows = this.returnedPromptMarks.carry(
          chatRuntimeHostKey(scope, scope.chatId),
          nextQueuedMessages,
          previous.queuedMessages ?? [],
          write?.movedMessages ?? [],
          returnedPromptId !== undefined && mutation?.type === 'return-prompt'
            ? returnPrompts(mutation.request, baseRevision)
            : returnedPromptsOf(restoredInput),
          returnedPromptId ?? restoredInput?.id,
        );
        const dispatchWasReleased =
          !turnActive &&
          previous.status === 'starting' &&
          (previousDispatchingRow !== undefined ||
            dispatchRowReturnedToQueue ||
            (mutation?.type === 'cancel' &&
              mutation.keepPromptAsFailed === true &&
              mutation.request.userMessageId === dispatchedUserMessageId));
        const {
          error: _previousError,
          emptyCompletionRecovery: _previousEmptyCompletionRecovery,
          ...runtimeWithoutPreviousTurnError
        } = previous;
        void _previousError;
        void _previousEmptyCompletionRecovery;
        const runtimeBase = installsDispatchStarting
          ? runtimeWithoutPreviousTurnError
          : previous;
        const status = installsDispatchStarting
          ? 'starting'
          : dispatchWasReleased
            ? nextQueuedMessageIds.length > 0
              ? 'queued'
              : 'idle'
            : !turnActive && nextQueuedMessageIds.length > 0
              ? 'queued'
              : previous.status === 'queued'
                ? 'idle'
                : previous.status;
        const keptFailed =
          mutation?.type === 'cancel' && mutation.keepPromptAsFailed === true;
        const terminalImplementationPending =
          persistedTabProvider(tab) === 'claude' &&
          isTerminalBackedInterfaceMode(
            getEffectiveClaudeChatInterfaceMode(tab?.interfaceMode),
          ) &&
          tab?.trackedPlanImplementation &&
          !tab.trackedPlanImplementation.outcome &&
          tab.trackedPlanImplementation.userMessageId ===
            previous.activeTurn?.userMessageId;
        const settlesStaleStart =
          status === 'starting' &&
          !installsDispatchStarting &&
          !terminalImplementationPending &&
          this.setupHolds.get(chatRuntimeHostKey(scope, scope.chatId))?.owner
            ?.state !== 'held' &&
          !(
            previous.activeTurn !== undefined &&
            this.unrecordedTurnEnds.has(
              awaitingSetupKey(scope, {
                chatId: scope.chatId,
                userMessageId: previous.activeTurn.userMessageId,
              }),
            )
          ) &&
          !getChatTurnOwnership()
            .getSnapshot(scope)
            .dispatchOwners.some((owner) => owner.reason === 'awaiting-start');
        const reconciled = projectReceiptRuntime(
          this.providerEventTurnPort,
          scope,
          {
            ...runtimeBase,
            status,
            queuedMessageIds: nextQueuedMessageIds,
            queuedMessages: carriedRows.rows,
            ...(turnActive && activeTurnUserMessageId
              ? {
                  activeTurn:
                    previous.activeTurn?.userMessageId ===
                    activeTurnUserMessageId
                      ? previous.activeTurn
                      : {
                          userMessageId: activeTurnUserMessageId,
                          startedAt:
                            previous.activeTurn?.startedAt ?? this.now(),
                        },
                }
              : {}),
            lastActivityAt: this.now(),
            ...(mutation?.type === 'cancel' && mutation.lastErrorMessage
              ? {
                  error: {
                    code: 'cancelled',
                    message: mutation.lastErrorMessage,
                    retryable: false,
                    occurredAt: new Date(this.now()).toISOString(),
                  },
                }
              : {}),
          },
          !settlesStaleStart,
        );
        if (keptFailed && reconciled.status === 'idle')
          reconciled.status = 'failed';
        const setupPrompts =
          tab && mutation?.type === 'end-setup-held'
            ? mutation.requests
                .filter(
                  (request) =>
                    !tab.messages.some(
                      (message) => message.id === request.userMessageId,
                    ),
                )
                .map((request) => buildUserMessage(request, this.now()))
            : [];
        const ended =
          tab && setupEnds.length > 0
            ? recordUnacceptedTurnEnds(
                { ...tab, messages: [...tab.messages, ...setupPrompts] },
                reconciled,
                setupEnds,
                this.now(),
              )
            : undefined;
        const mutations: ChatCoreMutation[] = [
          {
            type: 'runtime.patched',
            chatId: scope.chatId,
            runtime: ended?.runtime ?? reconciled,
          },
          ...setupPrompts.map((message): ChatCoreMutation => ({
            type: 'message.upserted',
            chatId: scope.chatId,
            message,
          })),
          ...(ended?.mutations ?? []),
        ];
        if (returnedPromptId !== undefined)
          mutations.push({
            type: 'message.removed',
            chatId: scope.chatId,
            messageId: returnedPromptId,
          });
        if (mutation?.type === 'agent-send-accepted') {
          const tab = current.tabsFile.tabs.find(
            (candidate) => candidate.id === scope.chatId,
          );
          if (!tab || (tab.inputDelivery && !isInputLedger(tab.inputDelivery)))
            throw new Error('Agent input ledger is unavailable');
          const ledger = tab.inputDelivery ?? {
            version: 1 as const,
            epoch: 0,
            rows: [],
          };
          if (
            !ledger.rows.some(
              (row) => row.id === mutation.request.userMessageId,
            )
          ) {
            mutations.push({
              type: 'tab.metadata_patched',
              tabId: tab.id,
              patch: {
                inputDelivery: {
                  ...ledger,
                  rows: [
                    ...ledger.rows,
                    {
                      id: mutation.request.userMessageId,
                      revision: 1,
                      createdAt: Date.parse(mutation.acceptance.acceptedAt),
                      state: 'queued',
                      text: mutation.request.text,
                      payload: structuredClone(mutation.request),
                      settingsKey: inputSettingsKey(tab),
                      attempts: [],
                    },
                  ],
                },
              },
            });
          }
        }
        if (mutation?.type === 'restore-input') {
          const tab = current.tabsFile.tabs.find((t) => t.id === scope.chatId);
          const ledger = tab?.inputDelivery;
          const row = ledger?.rows.find((r) => r.id === mutation.rowId);
          if (
            !isInputLedger(ledger) ||
            ledger.epoch !== mutation.epoch ||
            !row ||
            (mutation.steerAttemptId !== undefined
              ? !['sending', 'uncertain'].includes(row.state) ||
                row.currentAttemptId !== mutation.steerAttemptId
              : !['cancelled', 'editing'].includes(row.state) &&
                !(
                  mutation.allowUncertain === true && row.state === 'uncertain'
                )) ||
            (mutation.intent !== undefined &&
              row.queueIntent?.commandId !== mutation.intent)
          )
            throw new Error('The input is no longer available to queue');
          if (mutation.continuation) {
            const continuation = validOrdinaryContinuation(ledger, row);
            if (
              !continuation ||
              continuation.attemptId !== mutation.continuation.attemptId ||
              continuation.epoch !== mutation.continuation.epoch
            )
              throw new Error('The input is no longer available to queue');
          }
          mutations.push({
            type: 'tab.metadata_patched',
            tabId: scope.chatId,
            patch: {
              inputDelivery: {
                ...ledger,
                rows: ledger.rows.map((r) => {
                  if (r.id !== row.id) return r;
                  const {
                    ordinaryContinuation: _ordinaryContinuation,
                    ...rowWithoutContinuation
                  } = r;
                  void _ordinaryContinuation;
                  const attempts =
                    mutation.steerAttemptId === undefined
                      ? r.attempts
                      : r.attempts.map((attempt) => {
                          if (attempt.id !== mutation.steerAttemptId)
                            return attempt;
                          const { queueId: _queueId, ...handedBack } = attempt;
                          void _queueId;
                          return handedBack;
                        });
                  return {
                    ...withReturnedPrompts(rowWithoutContinuation, []),
                    attempts,
                    state: 'queued',
                    revision: r.revision + 1,
                    text: mutation.request.text,
                    payload: mutation.request,
                    ...(mutation.ordinaryOnly === true
                      ? { ordinaryOnly: true }
                      : {}),
                    draft: undefined,
                    queueIntent: undefined,
                  };
                }),
              },
            },
          });
        }
        const restoredAsyncQuestionId =
          mutation?.type === 'edit' || mutation?.type === 'restore-input'
            ? mutation.restoredAsyncQuestionId
            : mutation?.type === 'cancel'
              ? mutation.request.asyncQuestionId
              : undefined;
        if (restoredAsyncQuestionId) {
          mutations.push(
            ...reopenAsyncQuestionMutations(
              current.tabsFile.pendingQuestions,
              scope.chatId,
              restoredAsyncQuestionId,
            ),
          );
        }
        if (mutation?.type === 'edit') {
          const editedTab = current.tabsFile.tabs.find(
            (tab) => tab.id === scope.chatId,
          );
          const ledger = editedTab?.inputDelivery;
          if (
            isInputLedger(ledger) &&
            ledger.rows.some(
              (row) =>
                row.id === mutation.request.userMessageId &&
                row.payload.agentSenderProvenance &&
                row.state !== 'picked-up',
            )
          ) {
            mutations.push({
              type: 'tab.metadata_patched',
              tabId: scope.chatId,
              patch: {
                inputDelivery: {
                  ...ledger,
                  rows: ledger.rows.map((row) =>
                    row.id === mutation.request.userMessageId &&
                    row.state !== 'picked-up'
                      ? {
                          ...row,
                          revision: row.revision + 1,
                          state: 'queued',
                          text: mutation.request.text,
                          payload: {
                            ...mutation.request,
                            agentSent: row.payload.agentSent,
                            agentSenderProvenance:
                              row.payload.agentSenderProvenance,
                            hiddenContext: row.payload.hiddenContext,
                          },
                        }
                      : row,
                  ),
                },
              },
            });
          }
          const existingMessage = current.tabsFile.tabs
            .find((tab) => tab.id === scope.chatId)
            ?.messages.find(
              (message) => message.id === mutation.request.userMessageId,
            );
          if (existingMessage) {
            mutations.push({
              type: 'message.upserted',
              chatId: scope.chatId,
              message: restoreUserMessage(mutation.request, existingMessage),
            });
          }
        } else if (mutation?.type === 'settle-agent-input') {
          const tab = current.tabsFile.tabs.find(
            (candidate) => candidate.id === scope.chatId,
          );
          const ledger = tab?.inputDelivery;
          const userMessageId = mutation.request.userMessageId;
          if (
            tab &&
            isInputLedger(ledger) &&
            ledger.rows.some(
              (row) =>
                row.id === userMessageId &&
                row.state === 'queued' &&
                row.payload.agentSenderProvenance !== undefined,
            )
          ) {
            const now = this.now();
            mutations.push({
              type: 'tab.metadata_patched',
              tabId: scope.chatId,
              patch: {
                inputDelivery: {
                  ...ledger,
                  rows: ledger.rows.map((row) =>
                    row.id === userMessageId
                      ? {
                          ...row,
                          revision: row.revision + 1,
                          state: 'cancelled',
                          reason: mutation.reason,
                          attempts: row.attempts.map((attempt) =>
                            attempt.pickedUpAt === undefined
                              ? {
                                  ...attempt,
                                  withdrawnAt: attempt.withdrawnAt ?? now,
                                  turnOutcome: 'failed',
                                  turnSettledAt: now,
                                }
                              : attempt,
                          ),
                        }
                      : row,
                  ),
                },
              },
            });
            if (
              tab.turnEnds?.[userMessageId] === undefined &&
              tab.unacceptedTurnEnds?.[userMessageId] === undefined
            ) {
              mutations.push(
                recordUnacceptedTurnEnd(
                  tab,
                  userMessageId,
                  'failed',
                  this.now(),
                ),
              );
              settledAgentInputEnd = true;
            }
          }
        } else if (mutation?.type === 'cancel') {
          const tab = current.tabsFile.tabs.find(
            (candidate) => candidate.id === scope.chatId,
          );
          const ledger = tab?.inputDelivery;
          const agentRow = isInputLedger(ledger)
            ? ledger.rows.find(
                (row) =>
                  row.id === mutation.request.userMessageId &&
                  row.payload.agentSenderProvenance !== undefined,
              )
            : undefined;
          if (
            (mutation.lastErrorMessage || agentRow) &&
            isInputLedger(tab?.inputDelivery)
          ) {
            const now = this.now();
            mutations.push({
              type: 'tab.metadata_patched',
              tabId: scope.chatId,
              patch: {
                inputDelivery: {
                  ...tab.inputDelivery,
                  rows: tab.inputDelivery.rows.map((row) =>
                    row.id === mutation.request.userMessageId &&
                    row.state !== 'picked-up'
                      ? {
                          ...row,
                          revision: row.revision + 1,
                          state: 'cancelled',
                          reason: mutation.agentSendRefusalCode
                            ? `agent_send:${mutation.agentSendRefusalCode}`
                            : (mutation.lastErrorMessage ?? 'cancelled'),
                          attempts: row.attempts.map((attempt) =>
                            attempt.pickedUpAt === undefined
                              ? {
                                  ...attempt,
                                  withdrawnAt: attempt.withdrawnAt ?? now,
                                  turnOutcome: 'cancelled',
                                  turnSettledAt: now,
                                }
                              : attempt,
                          ),
                        }
                      : row,
                  ),
                },
              },
            });
          }
          mutations.push(
            ...(mutation.keepPromptAsFailed &&
            tab &&
            !tab.messages.some(
              ({ id }) => id === mutation.request.userMessageId,
            )
              ? [
                  {
                    type: 'message.upserted' as const,
                    chatId: scope.chatId,
                    message: buildUserMessage(mutation.request, this.now()),
                  },
                ]
              : []),
            ...(mutation.keepPromptAsFailed
              ? mutation.lastErrorMessage
                ? [
                    unsentPromptErrorRow(
                      scope.chatId,
                      mutation.request.userMessageId,
                      mutation.lastErrorMessage,
                      this.now(),
                    ),
                  ]
                : []
              : [
                  {
                    type: 'message.removed' as const,
                    chatId: scope.chatId,
                    messageId: mutation.request.userMessageId,
                  },
                ]),
            ...(tab
              ? [
                  recordUnacceptedTurnEnd(
                    tab,
                    mutation.request.userMessageId,
                    cancelledTurnEnd(mutation)[0],
                    this.now(),
                  ),
                ]
              : []),
          );
        }
        return mutations;
      },
      {
        ...(mutation?.type !== 'end-setup-held' && mutation?.commandResult
          ? {
              source: 'renderer-command',
              mutationId:
                mutation.type === 'agent-send-accepted'
                  ? `${mutation.commandResult.commandId}:agent-send-accepted`
                  : mutation.type === 'restore-input' &&
                      mutation.steerAttemptId !== undefined
                    ? `${mutation.commandResult.commandId}:steer-rejected-${mutation.commandResult.retryAttempt}`
                    : mutation.commandResult.commandId,
              commandResult: mutation.commandResult,
            }
          : { source: 'automation' }),
        ...(mutation?.type === 'agent-send-accepted'
          ? initiatedOnAcceptance(
              mutation.request,
              mutation.acceptance.acceptedAt,
            )
          : {}),
        ...(setupEnds.length > 0 ? { checkpoint: true } : {}),
        ...(mutation?.type === 'cancel' && mutation.keepPromptAsFailed
          ? { unsentRemoteInputId: mutation.request.userMessageId }
          : {}),
        chatIds: [scope.chatId],
        ...(write ? { onQueued: write.onQueued } : {}),
        ...(beforePublish ? { beforePublish } : {}),
      },
    );
    if (commit.applied)
      carriedRows?.committed(
        mutation?.type === 'end-setup-held'
          ? mutation.requests
          : mutation?.type === 'cancel' ||
              mutation?.type === 'consume-restored-input'
            ? [mutation.request]
            : [],
      );
    if (mutation?.type === 'cancel' && commit.applied) {
      this.deliverUnacceptedTurnEnd(
        scope,
        { chatId: scope.chatId, userMessageId: mutation.request.userMessageId },
        ...cancelledTurnEnd(mutation),
      );
    }
    if (
      mutation?.type === 'settle-agent-input' &&
      settledAgentInputEnd &&
      commit.applied
    ) {
      this.deliverUnacceptedTurnEnd(
        scope,
        { chatId: scope.chatId, userMessageId: mutation.request.userMessageId },
        'failed',
        mutation.reason,
      );
    }
    if (commit.applied) deliverSetupEnds();
  }

  public endDiscardedQueuedTurns(
    target: ChatScopeKey & { chatId: string },
    requests: readonly Pick<ChatSendMessageRequest, 'userMessageId'>[],
  ): void {
    for (const request of requests) {
      this.deliverUnacceptedTurnEnd(
        target,
        { chatId: target.chatId, userMessageId: request.userMessageId },
        'cancelled',
        'Cancelled',
      );
    }
  }

  public async settleRejectedStartup(
    target: ChatScopeKey & { chatId: string },
    message: string,
  ): Promise<void> {
    const snapshot = await this.repository.getState(target, {
      chatIds: [target.chatId],
    });
    const observed = snapshot.runtimeByChatId[target.chatId];
    if (observed?.status !== 'starting') return;
    const userMessageId = observed.activeTurn?.userMessageId;
    if (
      userMessageId &&
      (await this.repository.hasMutation(
        target,
        `${target.chatId}:${userMessageId}:accepted`,
      ))
    )
      return;
    await this.repository.transactWith(
      target,
      (current) => {
        const runtime = current.runtimeByChatId[target.chatId];
        if (
          current.tabsFile.revision !== snapshot.tabsFile.revision ||
          runtime?.status !== 'starting'
        )
          return [];
        return [
          {
            type: 'runtime.patched',
            chatId: target.chatId,
            runtime: runtimeForEvent(
              runtime,
              { type: 'error', error: message },
              this.now(),
            ),
          },
        ];
      },
      { source: 'automation', chatIds: [target.chatId] },
    );
  }

  public async replaceCompatibilityTabs(
    scope: ChatScopeKey,
    tabsFile: ChatTabsFile,
    options?: {
      expectedRevision?: number;
      protectAdhocCopies?: AdhocCopyRemoval;
      changedTabIds?: readonly string[];
      removedTabIds?: readonly string[];
      activeTabId?: string;
      authoritative?: boolean;
      beforePublish?: () => void;
      preparePublish?: () => Promise<void>;
    },
  ): Promise<ChatTabsFile> {
    const current = await this.repository.getState(scope);
    const incomingTabIds = new Set(tabsFile.tabs.map((tab) => tab.id));
    const removedTabIds = new Set([
      ...(options?.authoritative === true
        ? current.tabsFile.tabs.map((tab) => tab.id)
        : []),
      ...(options?.authoritative === true ||
      (options?.changedTabIds === undefined &&
        tabsFile.revision === current.tabsFile.revision)
        ? current.tabsFile.tabs
            .filter((tab) => !incomingTabIds.has(tab.id))
            .map((tab) => tab.id)
        : []),
      ...(options?.removedTabIds ?? []),
    ]);
    await this.assertPrimaryTabsUnprotected(
      scope,
      [
        ...removedTabIds,
        ...chatTabsBecomingFiles(current.tabsFile.tabs, tabsFile.tabs),
      ],
      'delete',
    );
    const replacementTabsFile: ChatTabsFile = {
      ...tabsFile,
      tabs: tabsFile.tabs.map((tab) => {
        const existing =
          current.tabsFile.tabs.find((candidate) => candidate.id === tab.id) ??
          current.archivesFile.archived.find((entry) => entry.tab.id === tab.id)
            ?.tab;
        return preservePersistedPrimaryRole(tab, existing);
      }),
    };
    await this.assertPrimaryTabsUnprotected(
      scope,
      replacementTabsFile.tabs
        .filter(
          (tab) =>
            tab.autoArchive === true &&
            current.tabsFile.tabs.find((candidate) => candidate.id === tab.id)
              ?.autoArchive !== true,
        )
        .map((tab) => tab.id),
      'auto_archive',
    );
    const state = await this.repository.replaceCompatibilityTabs(
      scope,
      replacementTabsFile,
      {
        expectedRevision: options?.expectedRevision,
        protectAdhocCopies: options?.protectAdhocCopies,
        ...(options?.changedTabIds
          ? { changedTabIds: options.changedTabIds }
          : {}),
        ...(options?.removedTabIds
          ? { removedTabIds: options.removedTabIds }
          : {}),
        ...(options?.activeTabId ? { activeTabId: options.activeTabId } : {}),
        ...(options?.authoritative ? { authoritative: true } : {}),
        ...(options?.beforePublish
          ? { beforePublish: options.beforePublish }
          : {}),
        ...(options?.preparePublish
          ? { preparePublish: options.preparePublish }
          : {}),
        source: 'migration',
        additionalTabMutations: (tab, current): ChatCoreMutation[] => {
          if (options?.authoritative) return [];
          const runtime = current.runtimeByChatId[tab.id];
          const dispatching = runtime?.queuedMessages?.find(
            (row) =>
              row.dispatching === true &&
              row.request.userMessageId === runtime.activeTurn?.userMessageId &&
              tab.messages.some(
                (message) =>
                  message.role === 'user' &&
                  message.id === row.request.userMessageId,
              ),
          );
          if (!runtime || !dispatching) return [];
          return [
            ...retireSupersededPlanExitMutations(
              current.tabsFile.tabs.find((previous) => previous.id === tab.id),
            ),
            {
              type: 'runtime.patched',
              chatId: tab.id,
              runtime: {
                ...runtime,
                queuedMessageIds: runtime.queuedMessageIds.filter(
                  (id) => id !== dispatching.id,
                ),
                queuedMessages: (runtime.queuedMessages ?? []).filter(
                  (row) => row.id !== dispatching.id,
                ),
              },
            },
          ];
        },
      },
    );
    return state.tabsFile;
  }

  public async appendIdleChatDisplayMessage(
    scope: ChatScopeKey,
    chatId: string,
    message: PersistedChatMessage,
    options?: { readonly canAppend?: () => boolean },
  ): Promise<'written' | 'exists' | 'busy' | 'missing'> {
    let outcome: 'written' | 'exists' | 'busy' | 'missing' = 'missing';
    await this.repository.transactWith(
      scope,
      (current, _revision, context) => {
        if (options?.canAppend && !options.canAppend()) {
          outcome = 'missing';
          return [];
        }
        const tab = current.tabsFile.tabs.find(
          (candidate) => candidate.id === chatId,
        );
        if (!tab || tab.kind === 'file' || tab.readOnly) {
          outcome = 'missing';
          return [];
        }
        if (
          tab.messages.some((candidate) => candidate.id === message.id) ||
          context.hasRemovedMessage(message.id, chatId)
        ) {
          outcome = 'exists';
          return [];
        }
        const runtime = current.runtimeByChatId[chatId];
        if (
          runtime &&
          (runtime.activeTurn !== undefined ||
            runtime.queuedMessageIds.length > 0 ||
            runtime.status === 'queued' ||
            runtime.status === 'starting' ||
            runtime.status === 'streaming' ||
            runtime.status === 'awaiting_input' ||
            runtime.status === 'completing')
        ) {
          outcome = 'busy';
          return [];
        }
        outcome = 'written';
        return [{ type: 'message.upserted', chatId, message }];
      },
      {
        source: 'automation',
        mutationId: `${chatId}:${message.id}:display-row`,
        chatIds: [chatId],
        messageAnchor: { messageId: message.id },
      },
    );
    return outcome;
  }

  public async updateCompatibilityTab(
    scope: ChatScopeKey,
    chatId: string,
    update: (
      tab: PersistedChatTab,
      runtime: ChatRuntimeState | undefined,
    ) => PersistedChatTab | null,
    mutationId?: string,
    options?: {
      metadataOnly?: boolean;
      validateCurrent?: () => Promise<void>;
      beforePublish?: () => void;
    },
  ): Promise<{ tabsFile: ChatTabsFile; updated: boolean }> {
    let updated = false;
    const commit = await this.repository.transactWith(
      scope,
      async (current) => {
        const tab = current.tabsFile.tabs.find(
          (candidate) => candidate.id === chatId,
        );
        if (!tab) return [];
        const nextTab = update(tab, current.runtimeByChatId[chatId]);
        if (!nextTab) return [];
        await options?.validateCurrent?.();
        updated = true;
        const patch = options?.metadataOnly
          ? tabMetadataPatch(tab, nextTab)
          : undefined;
        return patch
          ? [{ type: 'tab.metadata_patched', tabId: chatId, patch }]
          : [{ type: 'tab.created', tab: nextTab }];
      },
      {
        ...{
          source: 'migration',
          ...(mutationId ? { mutationId } : {}),
        },
        ...(options?.metadataOnly
          ? {}
          : { chatIds: [chatId], fullTranscript: true }),
        ...(options?.beforePublish && { beforePublish: options.beforePublish }),
      },
    );
    return { tabsFile: commit.state.tabsFile, updated };
  }

  public async updateCompatibilityTabs(
    scope: ChatScopeKey,
    update: (tabsFile: ChatTabsFile) => ChatTabsFile,
    mutationId?: string,
    transcriptChatIds?: readonly string[],
  ): Promise<ChatTabsFile> {
    const commit = await this.repository.transactWith(
      scope,
      (current) => {
        const incoming = update(current.tabsFile);
        const currentById = new Map(
          current.tabsFile.tabs.map((tab) => [tab.id, tab]),
        );
        const roleSafeIncoming: ChatTabsFile = {
          ...incoming,
          tabs: incoming.tabs.map((tab) => {
            const existing =
              currentById.get(tab.id) ??
              current.archivesFile.archived.find(
                (entry) => entry.tab.id === tab.id,
              )?.tab;
            return preservePersistedPrimaryRole(tab, existing);
          }),
        };
        const mutations: ChatCoreMutation[] = roleSafeIncoming.tabs
          .filter((tab) => !sameChatStateValue(currentById.get(tab.id), tab))
          .map((tab) => ({ type: 'tab.created' as const, tab }));
        if (mutations.length > 0) {
          mutations.push({
            type: 'tab.order_changed',
            tabIds: roleSafeIncoming.tabs.map(({ id }) => id),
          });
          mutations.push({
            type: 'tab.active_changed',
            activeTabId: roleSafeIncoming.activeTabId,
            ...(roleSafeIncoming.lastActiveEditableChatId
              ? {
                  lastActiveEditableChatId:
                    roleSafeIncoming.lastActiveEditableChatId,
                }
              : {}),
            ...(roleSafeIncoming.lastActiveChatProvider
              ? {
                  lastActiveChatProvider:
                    roleSafeIncoming.lastActiveChatProvider,
                }
              : {}),
          });
        }
        if (roleSafeIncoming.pendingQuestions !== undefined) {
          const remaining = new Map(
            (current.tabsFile.pendingQuestions ?? []).map((question) => [
              question.requestId,
              question,
            ]),
          );
          for (const question of roleSafeIncoming.pendingQuestions) {
            if (
              !sameChatStateValue(remaining.get(question.requestId), question)
            )
              mutations.push({ type: 'pending_question.upserted', question });
            remaining.delete(question.requestId);
          }
          for (const question of Array.from(remaining.values()))
            mutations.push({
              type: 'pending_question.removed',
              requestId: question.requestId,
              chatId: question.chatId,
            });
        }
        return mutations;
      },
      {
        source: 'migration',
        ...(mutationId ? { mutationId } : {}),
        ...(transcriptChatIds ? { chatIds: transcriptChatIds } : {}),
      },
    );
    return commit.state.tabsFile;
  }

  public isProposalRevisionPending(
    scope: ChatScopeKey,
    chatId: string,
    requestId: string | undefined,
  ): boolean {
    return (
      requestId !== undefined &&
      this.proposalRevisionPending.get(proposalChatKey(scope, chatId)) ===
        requestId
    );
  }

  public async consumeTranscript<T>(
    scope: ChatScopeKey,
    chatId: string,
    fullOutputs: boolean,
    consume: (messages: AsyncIterable<PersistedChatMessage>) => Promise<T>,
    options?: TranscriptConsumeOptions,
  ): Promise<T> {
    return this.repository.consumeTranscript(
      scope,
      chatId,
      fullOutputs,
      consume,
      options,
    );
  }

  public async consumeTranscriptPreview<T>(
    scope: ChatScopeKey,
    chatId: string,
    consume: (
      messages: AsyncIterable<PersistedChatMessage>,
      descriptor: TranscriptDescriptor,
      read: TranscriptPreviewRead,
    ) => Promise<T>,
    isCurrent?: () => boolean,
    options?: TranscriptPreviewOptions,
    consumePinned?: (preview: CapturedTranscriptPreview) => Promise<T>,
  ): Promise<T> {
    return this.repository.consumeTranscriptPreview(
      scope,
      chatId,
      consume,
      isCurrent,
      options,
      consumePinned,
    );
  }

  public isDispatchInFlight(
    target: ChatScopeKey & { chatId: string },
  ): boolean {
    return this.dispatchesInFlight.has(
      chatRuntimeHostKey(target, target.chatId),
    );
  }

  public async hasLegacyIncompatibleEffort(
    scope: ChatScopeKey,
    chatId: string,
    entryId?: string,
  ): Promise<boolean> {
    const state = await this.repository.getCommittedStateAt(scope, 0);
    return this.legacyIncompatibleEffort(state, chatId, entryId);
  }

  private legacyIncompatibleEffort(
    state: CanonicalChatState,
    chatId: string,
    entryId?: string,
  ): boolean {
    const tab = state.tabsFile.tabs.find(
      (candidate) => candidate.id === chatId,
    );
    if (hasPersistentEffort(tab)) return true;
    if (entryId === undefined) return false;
    const row = state.runtimeByChatId[chatId]?.queuedMessages?.find(
      (candidate) => candidate.id === entryId,
    );
    return (
      hasPersistentEffort(row?.request) ||
      hasPersistentEffort(row?.request.turnOverride)
    );
  }

  public acquireLegacyEffortAdmission(
    target: ChatScopeKey & { chatId: string },
    options: {
      request?: ChatSendMessageRequest;
      entryId?: string;
    } = {},
  ): Promise<() => void> {
    const { chatId } = target;
    const { request, entryId } = options;
    return this.repository.acquireMutationGuard(
      target,
      (current, mutations) => {
        if (mutations.length === 0) {
          if (
            this.legacyIncompatibleEffort(current, chatId, entryId) ||
            hasPersistentEffort(request) ||
            hasPersistentEffort(request?.turnOverride)
          )
            throw new LegacyEffortRefusal();
          return;
        }
        const changes = mutations.filter(
          (mutation) =>
            (mutation.type === 'tab.created' && mutation.tab.id === chatId) ||
            (mutation.type === 'tab.metadata_patched' &&
              mutation.tabId === chatId) ||
            (entryId !== undefined &&
              mutation.type === 'runtime.patched' &&
              mutation.chatId === chatId),
        );
        if (
          changes.length > 0 &&
          this.legacyIncompatibleEffort(
            changes.reduce(applyMutation, current),
            chatId,
            entryId,
          )
        )
          throw classifyError(
            new Error(
              'Wait for the current message action to finish before selecting Persistent.',
            ),
            'external.state_changed',
          );
      },
    );
  }

  public async getCompatibilityTabs(
    scope: ChatScopeKey,
    selection: ChatReadSelection = {},
  ): Promise<ChatTabsFile> {
    return (await this.repository.getState(scope, selection)).tabsFile;
  }

  public async getCompatibilityTabsAt(
    scope: ChatScopeKey,
    revision: number,
    selection: ChatReadSelection = {},
  ): Promise<ChatTabsFile> {
    return (
      await this.repository.getCommittedStateAt(scope, revision, selection)
    ).tabsFile;
  }

  public async assertPrimaryTabsUnprotected(
    scope: ChatScopeKey,
    tabIds: readonly string[],
    operation: PrimaryChatProtectedOperation,
  ): Promise<void> {
    const uniqueTabIds = Array.from(new Set(tabIds));
    if (uniqueTabIds.length === 0) return;
    const [{ isRegistryPrimaryChat, PrimaryChatProtectedError }, state] =
      await Promise.all([
        import('../bots/primary-chat'),
        this.repository.getState(scope, {
          chatIds: uniqueTabIds,
          pageOnly: true,
        }),
      ]);
    for (const tabId of uniqueTabIds) {
      const tab =
        state.tabsFile.tabs.find((candidate) => candidate.id === tabId) ??
        state.archivesFile.archived.find((entry) => entry.tab.id === tabId)
          ?.tab;
      if (
        tab?.role === 'primary' ||
        isRegistryPrimaryChat(scope.projectId, scope.worktreeId, tabId)
      ) {
        throw new PrimaryChatProtectedError(operation);
      }
    }
  }

  public async ensurePrimaryTab(
    scope: ChatScopeKey,
    tabId: string,
    assertCanCommit?: () => void,
  ): Promise<void> {
    await this.repository.transactWith(
      scope,
      (current) => {
        assertCanCommit?.();
        const existing = current.tabsFile.tabs.find((tab) => tab.id === tabId);
        if (existing?.kind === 'file') {
          throw new Error('A Primary chat tab cannot use a file tab id.');
        }
        if (existing?.role === 'primary') return [];
        if (existing) {
          const trustedRolePatch: ChatTabMetadataPatch & { role: 'primary' } = {
            role: 'primary',
            title: existing.title,
          };
          const rolePatch: ChatCoreMutation = {
            type: 'tab.metadata_patched',
            tabId,
            patch: trustedRolePatch,
          };
          return [rolePatch];
        }
        const tab: PersistedChatTab = {
          ...createPersistedChatTab({
            id: tabId,
            createdAt: new Date(this.now()).toISOString(),
          }),
          role: 'primary',
        };
        const mutations: ChatCoreMutation[] = [{ type: 'tab.created', tab }];
        if (!current.tabsFile.activeTabId) {
          mutations.push({ type: 'tab.active_changed', activeTabId: tabId });
        }
        return mutations;
      },
      {
        source: 'migration',
        mutationId: randomUUID(),
        checkpoint: true,
        chatIds: [tabId],
        trustedPrimaryRoleChange: true,
        ...(assertCanCommit ? { beforePublish: assertCanCommit } : {}),
      },
    );
  }

  public async clearPrimaryRole(
    scope: ChatScopeKey,
    tabId: string,
    assertCanCommit?: () => void,
  ): Promise<void> {
    await this.repository.transactWith(
      scope,
      (current) => {
        assertCanCommit?.();
        const existing = current.tabsFile.tabs.find((tab) => tab.id === tabId);
        if (!existing || existing.role !== 'primary') return [];
        const trustedRolePatch: ChatTabMetadataPatch & { role: null } = {
          role: null,
          title: existing.title,
        };
        const rolePatch: ChatCoreMutation = {
          type: 'tab.metadata_patched',
          tabId,
          patch: trustedRolePatch,
        };
        return [rolePatch];
      },
      {
        source: 'migration',
        mutationId: randomUUID(),
        checkpoint: true,
        chatIds: [tabId],
        trustedPrimaryRoleChange: true,
        ...(assertCanCommit ? { beforePublish: assertCanCommit } : {}),
      },
    );
  }

  public async getCommittedWatcherSnapshot(
    scope: ChatScopeKey,
  ): Promise<ChatStateSnapshot> {
    const state = await this.repository.getState(scope, { chatIds: [] });
    const { getChatQueueService } = await import('./chat-queue-service');
    const runtimeByChatId: ChatStateSnapshot['runtimeByChatId'] = {};
    for (const [chatId, runtime] of Object.entries(state.runtimeByChatId)) {
      runtimeByChatId[chatId] = projectChatRuntime(runtime);
    }
    return {
      schemaVersion: 1,
      projectId: scope.projectId,
      worktreeId: scope.worktreeId,
      revision: state.tabsFile.revision ?? 0,
      tabsFile: state.tabsFile,
      archives: [],
      runtimeByChatId,
      queue: getChatQueueService().getWorktreeSnapshots(
        scope.projectId,
        scope.worktreeId,
      ),
    };
  }

  public async archiveCompatibilityTab(
    scope: ChatScopeKey,
    entry: ArchivedChatEntry,
  ): Promise<ArchivedChatsFile> {
    await this.assertPrimaryTabsUnprotected(scope, [entry.tab.id], 'archive');
    const commit = await this.repository.transactWith(
      scope,
      (current) => {
        const currentTab = current.tabsFile.tabs.find(
          (candidate) => candidate.id === entry.tab.id,
        );
        if (!currentTab) {
          throw new Error(`Unknown compatibility archive tab: ${entry.tab.id}`);
        }
        const completedAt = Number.isFinite(Date.parse(entry.archivedAt))
          ? Date.parse(entry.archivedAt)
          : this.now();
        const messages = settlePersistedInterruptedMessages(
          currentTab.messages,
          completedAt,
          current.runtimeByChatId[currentTab.id],
        );
        const finalizedTab =
          messages === currentTab.messages
            ? currentTab
            : { ...currentTab, messages };
        return [
          { type: 'tab.removed', tabId: currentTab.id },
          {
            type: 'archive.upserted',
            entry: {
              ...entry,
              tab: finalizedTab,
              turnFence: archiveTurnFence(
                finalizedTab,
                this.turnHandoff.getState({
                  ...scope,
                  chatId: currentTab.id,
                }) ?? current.runtimeByChatId[currentTab.id]?.turn,
                completedAt,
              ),
              turnCount: countTurns(finalizedTab),
            },
          },
        ];
      },
      {
        ...{
          source: 'migration',
          mutationId: `legacy-archive:${entry.tab.id}:${entry.archivedAt}`,
          checkpoint: true,
        },
        chatIds: [entry.tab.id],
      },
    );
    await revokeClosedChatSecrets({ ...scope, chatId: entry.tab.id });
    return commit.state.archivesFile;
  }

  public async getCompatibilityArchives(
    scope: ChatScopeKey,
    selection: ChatReadSelection = {},
  ): Promise<ArchivedChatsFile> {
    return (await this.repository.getState(scope, selection)).archivesFile;
  }

  public async getInitialChatTitlePrompt(
    scope: ChatScopeKey,
    chatId: string,
  ): Promise<string | null> {
    const settledKey = initialTitleChatKey(scope, chatId);
    if (this.settledInitialTitleChats.has(settledKey)) return null;
    const state = await this.repository.getState(scope, { chatIds: [chatId] });
    const tab =
      state.tabsFile.tabs.find((candidate) => candidate.id === chatId) ??
      state.archivesFile.archived.find((entry) => entry.tab.id === chatId)?.tab;
    if (!tab) return null;
    if (!isInitialChatTitleEligible(tab)) {
      if (tab.automaticTitleState !== 'pending') {
        this.settledInitialTitleChats.add(settledKey);
      }
      return null;
    }
    const titleText = (message: PersistedChatMessage): string =>
      message.blocks
        .filter((block) => block.type === 'text')
        .map((block) => block.text)
        .join('')
        .trim();
    const marked: { id: string; digest?: string; text: string }[] = [];
    const unmarked = await this.repository.consumeTranscript(
      scope,
      chatId,
      false,
      async (messages) => {
        for await (const message of messages) {
          if (
            message.role !== 'user' ||
            message.hidden === true ||
            message.parentToolUseId ||
            message.parentBlockId ||
            message.userMessageSource === 'deferred_tools_reload' ||
            message.userMessageSource === 'immediate_turn_restart'
          )
            continue;
          if (message.handoffPending !== true) return titleText(message);
          marked.push({
            id: message.id,
            digest: promptTextDigest(message),
            text: titleText(message),
          });
        }
        return null;
      },
    );
    for (const prompt of marked)
      if (
        prompt.digest !== undefined &&
        (await this.repository.hasMutation(
          scope,
          handoffReceiptId(chatId, prompt.id, prompt.digest),
        ))
      )
        return prompt.text;
    return unmarked;
  }

  public async commitInitialChatTitle(
    scope: ChatScopeKey,
    chatId: string,
    description: string,
  ): Promise<boolean> {
    const title = description.trim();
    if (!title) return false;
    const commit = await this.repository.transactWith(
      scope,
      (current) => {
        const live = current.tabsFile.tabs.find(
          (candidate) => candidate.id === chatId,
        );
        const archived = live
          ? undefined
          : current.archivesFile.archived.find(
              (entry) => entry.tab.id === chatId,
            );
        const tab = live ?? archived?.tab;
        if (!tab || !isInitialChatTitleEligible(tab)) return [];
        if (live)
          return [
            {
              type: 'tab.metadata_patched',
              tabId: chatId,
              patch: { description: title, automaticTitleState: 'closed' },
            },
          ];
        if (!archived) return [];
        return [
          {
            type: 'archive.upserted',
            entry: {
              ...archived,
              tab: {
                ...archived.tab,
                description: title,
                automaticTitleState: 'closed',
              },
            },
          },
        ];
      },
      { source: 'automation', chatIds: [chatId] },
    );
    if (commit.applied) {
      this.settledInitialTitleChats.add(initialTitleChatKey(scope, chatId));
    }
    return commit.applied;
  }

  public async replaceCompatibilityArchives(
    scope: ChatScopeKey,
    archivesFile: ArchivedChatsFile,
    options: { authoritative?: boolean } = {},
  ): Promise<ArchivedChatsFile> {
    const { isRegistryPrimaryChat, PrimaryChatProtectedError } =
      await import('../bots/primary-chat');
    const commit = await this.repository.transactWith(
      scope,
      (current, _revision, transaction) => {
        const mutations: ChatCoreMutation[] = [];
        const freshCompatibilitySnapshot =
          archivesFile.revision !== undefined &&
          archivesFile.revision === current.archivesFile.revision;
        const replacementArchivesFile: ArchivedChatsFile = {
          ...archivesFile,
          archived: archivesFile.archived.map((entry) => {
            const existing =
              current.tabsFile.tabs.find((tab) => tab.id === entry.tab.id) ??
              current.archivesFile.archived.find(
                (candidate) => candidate.tab.id === entry.tab.id,
              )?.tab;
            return {
              ...entry,
              tab: preservePersistedPrimaryRole(entry.tab, existing),
            };
          }),
        };
        const incomingArchiveIds = new Set(
          replacementArchivesFile.archived.map((entry) => entry.tab.id),
        );
        const currentById = new Map(
          current.archivesFile.archived.map((entry) => [entry.tab.id, entry]),
        );
        if (freshCompatibilitySnapshot || options.authoritative) {
          for (const entry of current.archivesFile.archived) {
            if (!incomingArchiveIds.has(entry.tab.id)) {
              if (
                entry.tab.role === 'primary' ||
                isRegistryPrimaryChat(
                  scope.projectId,
                  scope.worktreeId,
                  entry.tab.id,
                )
              )
                throw new PrimaryChatProtectedError('delete');
              mutations.push({
                type: 'archive.removed',
                archiveEntryId: entry.tab.id,
                chatId: entry.tab.id,
              });
            }
          }
        }
        for (const entry of [...replacementArchivesFile.archived].reverse()) {
          if (
            !currentById.has(entry.tab.id) &&
            options.authoritative !== true &&
            transaction.hasRemovedArchiveEntry(entry.tab.id)
          ) {
            continue;
          }
          const canonical = currentById.get(entry.tab.id);
          let next =
            freshCompatibilitySnapshot ||
            options.authoritative === true ||
            !canonical
              ? entry
              : canonical;
          if (canonical?.tab.automaticTitleState) {
            next = {
              ...next,
              tab: {
                ...next.tab,
                automaticTitleState: canonical.tab.automaticTitleState,
              },
            };
          }
          if (canonical && options.authoritative !== true) {
            const tab = { ...next.tab };
            if (
              Object.prototype.propertyIsEnumerable.call(next.tab, 'messages')
            ) {
              const retained = Object.prototype.propertyIsEnumerable.call(
                canonical.tab,
                'messages',
              )
                ? canonical.tab.messages.filter(isMcpActivationMessage)
                : [];
              tab.messages = mergePersistedMessagesById(
                retained,
                next.tab.messages.filter(
                  (message) => !isMcpActivationMessage(message),
                ),
              );
            }
            for (const key of [
              'mcpActivation',
              'inputDelivery',
              'trackedPlanImplementation',
              'lastAcceptedUserMessageId',
              'unacceptedTurnEnds',
              'turnEnds',
              'rootTurnInputIds',
              'remoteTurnLatch',
              'remoteTurnPendingBind',
              'reducedRootTerminalTurnIds',
              'interruptedTurns',
              'autoArchiveTurnId',
            ] as const) {
              if (canonical.tab[key] === undefined) delete tab[key];
              else Object.assign(tab, { [key]: canonical.tab[key] });
            }
            next = { ...next, tab };
          }
          if (canonical?.turnFence && !next.turnFence)
            next = { ...next, turnFence: canonical.turnFence };
          mutations.push({
            type: 'archive.upserted',
            ...(options.authoritative
              ? { replaceTranscript: true as const }
              : {}),
            entry: next,
          });
        }
        return mutations;
      },
      {
        source: 'import',
        checkpoint: true,
        fullTranscript: options.authoritative === true,
      },
    );
    return commit.state.archivesFile;
  }

  public async readCompatibilityArchive(
    scope: ChatScopeKey,
    chatId: string,
    fullTranscript = true,
  ): Promise<ArchivedChatEntry | null> {
    const state = await this.repository.getState(scope, {
      chatIds: [chatId],
      fullTranscript,
      pageOnly: !fullTranscript,
    });
    return (
      state.archivesFile.archived.find((entry) => entry.tab.id === chatId) ??
      null
    );
  }

  public async expireAppAdvisorArchives(
    worktreeId: string,
    beforeMs: number,
  ): Promise<void> {
    const { expireAppAdvisorArchives } =
      await import('@canopy/core-runtime/node/app-advisor/archive-retention');
    await expireAppAdvisorArchives(this.repository, worktreeId, beforeMs);
  }

  public async removeCompatibilityArchive(
    scope: ChatScopeKey,
    chatId: string,
  ): Promise<ArchivedChatEntry | null> {
    let removed: ArchivedChatEntry | null = null;
    await this.repository.transactWith(
      scope,
      (current) => {
        removed =
          current.archivesFile.archived.find(
            (entry) => entry.tab.id === chatId,
          ) ?? null;
        return removed
          ? [
              {
                type: 'archive.removed' as const,
                archiveEntryId: chatId,
                chatId,
              },
            ]
          : [];
      },
      { source: 'migration', checkpoint: true },
    );
    return removed;
  }

  public async copyStorageChats(
    ...args: Parameters<ChatStateService['copyStorageChatsInternal']>
  ): Promise<void> {
    const [source, destination] = args;
    this.refuseScopeWritesUnderDaemonRoute(source, destination);
    if (
      isReadOnlyWorkflowArchiveScope(
        destination.projectId,
        destination.worktreeId,
      )
    ) {
      throw new WorkflowChatScopeAccessError();
    }
    const revision = selectedWorkflowSelectionRevisionNow();
    const assertAccess = async (): Promise<void> => {
      await assertWorkflowChatScopeAccess(source.projectId, source.worktreeId);
      await assertWorkflowChatScopeAccess(
        destination.projectId,
        destination.worktreeId,
      );
    };
    const beforePublish = args[7];
    const preparePublish = args[8];
    const protectedScope =
      isWorkflowChatScope(source.projectId, source.worktreeId) ||
      isWorkflowChatScope(destination.projectId, destination.worktreeId);
    if (protectedScope) {
      await assertAccess();
      args[7] = (): void => {
        beforePublish?.();
        if (
          selectedWorkflowSelectionRevisionNow() !== revision ||
          !isWorkflowScopeVisibleNow(source.projectId, source.worktreeId) ||
          !isWorkflowScopeVisibleNow(
            destination.projectId,
            destination.worktreeId,
          )
        ) {
          throw new WorkflowChatScopeAccessError();
        }
      };
      args[8] = async (): Promise<void> => {
        await preparePublish?.();
        await assertAccess();
      };
    }
    await this.copyStorageChatsInternal(...args);
  }

  private async copyStorageChatsInternal(
    source: ChatScopeKey,
    destination: ChatScopeKey,
    tabsFile: ChatTabsFile,
    archivesFile: ArchivedChatsFile = { version: 1, archived: [] },
    sourceChatIds?: Readonly<Record<string, string>>,
    transformMessage?: ChatStorageImportOptions['transformMessage'],
    throughMessageIds?: ChatStorageImportOptions['throughMessageIds'],
    beforePublish?: ChatStorageImportOptions['beforePublish'],
    preparePublish?: ChatStorageImportOptions['preparePublish'],
    purpose: 'fork' | 'move' = 'move',
  ): Promise<void> {
    const sourceTabIds = [
      ...tabsFile.tabs.map((tab) => sourceChatIds?.[tab.id] ?? tab.id),
      ...archivesFile.archived.map(
        (entry) => sourceChatIds?.[entry.tab.id] ?? entry.tab.id,
      ),
    ];
    await this.assertPrimaryTabsUnprotected(source, sourceTabIds, purpose);
    const copiedTabsFile: CopiedChatFiles['tabsFile'] = {
      ...tabsFile,
      tabs: tabsFile.tabs.map((tab) =>
        stripPendingBind(withoutPersistedTabRole(tab)),
      ),
    };
    const copiedArchivesFile: CopiedChatFiles['archivesFile'] = {
      ...archivesFile,
      archived: archivesFile.archived.map((entry) => ({
        ...entry,
        tab: stripPendingBind(withoutPersistedTabRole(entry.tab)),
      })),
    };
    await this.repository.copyChats(
      source,
      destination,
      { tabsFile: copiedTabsFile, archivesFile: copiedArchivesFile },
      sourceChatIds,
      transformMessage,
      throughMessageIds,
      beforePublish,
      preparePublish,
      purpose,
    );
  }

  public async captureStorageScope(
    scope: ChatScopeKey,
    destination: ChatStorageV2,
    allowDuringScopeDeletion = false,
    captureExecutor?: (
      source: ChatStorageV2,
      destination: ChatStorageV2,
    ) => Promise<void>,
    appendToPublishedCapture = false,
  ): Promise<void> {
    this.refuseScopeWritesUnderDaemonRoute(scope);
    await this.repository.captureScope(
      scope,
      destination,
      allowDuringScopeDeletion,
      captureExecutor,
      appendToPublishedCapture,
    );
  }

  public async importStorageScope(
    scope: ChatScopeKey,
    source: ChatStorageV2,
    tabsFile: ChatTabsFile,
    archivesFile: ArchivedChatsFile,
    options: ChatStorageImportOptions = {},
  ): Promise<void> {
    this.refuseScopeWritesUnderDaemonRoute(scope);
    if (isReadOnlyWorkflowArchiveScope(scope.projectId, scope.worktreeId)) {
      throw new WorkflowChatScopeAccessError();
    }
    const current = await this.repository.getState(scope);
    const importedTabIds = [
      ...tabsFile.tabs.map((tab) => tab.id),
      ...archivesFile.archived.map((entry) => entry.tab.id),
    ];
    const currentTabIds = [
      ...current.tabsFile.tabs.map((tab) => tab.id),
      ...current.archivesFile.archived.map((entry) => entry.tab.id),
    ];
    await this.assertPrimaryTabsUnprotected(
      scope,
      options.merge ? importedTabIds : currentTabIds,
      'delete',
    );
    const importedTabsFile: CopiedChatFiles['tabsFile'] = {
      ...tabsFile,
      tabs: tabsFile.tabs.map((tab) => {
        const existing =
          current.tabsFile.tabs.find((candidate) => candidate.id === tab.id) ??
          current.archivesFile.archived.find((entry) => entry.tab.id === tab.id)
            ?.tab;
        return stripPendingBind(preservePersistedPrimaryRole(tab, existing));
      }),
    };
    const importedArchivesFile: CopiedChatFiles['archivesFile'] = {
      ...archivesFile,
      archived: archivesFile.archived.map((entry) => {
        const existing =
          current.tabsFile.tabs.find((tab) => tab.id === entry.tab.id) ??
          current.archivesFile.archived.find(
            (candidate) => candidate.tab.id === entry.tab.id,
          )?.tab;
        return {
          ...entry,
          tab: stripPendingBind(
            preservePersistedPrimaryRole(entry.tab, existing),
          ),
        };
      }),
    };
    this.turnHandoff.invalidateScope(scope);
    await this.repository.importScope(
      scope,
      source,
      { tabsFile: importedTabsFile, archivesFile: importedArchivesFile },
      options,
    );
  }

  public async flushScope(
    projectId: string,
    worktreeId: string,
  ): Promise<void> {
    if (this.scopeRoute.isDaemon({ projectId, worktreeId }))
      return this.scopeRoute.flush({ projectId, worktreeId });
    return this.repository.flushScope({ projectId, worktreeId });
  }

  public async drain(): Promise<void> {
    this.draining = true;
    try {
      await this.turnHandoff.flushAll();
      await this.repository.drainAll();
    } finally {
      this.disposeTurnHandoff();
      if (chatStateService === this) {
        setTurnLifecycleSink(null);
        setTurnLifecycleEndedLookup(null);
      }
      this.unsubscribeStorageDiagnostics();
      this.uninstallScopeResidencyHook();
    }
  }

  public async runWithScopeActivity<T>(
    scope: ChatScopeKey,
    operation: () => Promise<T>,
  ): Promise<T> {
    const lifecycleKey = chatScopeLifecycleKey(scope);
    const inheritedLeases = (this.scopeActivityLeases.getStore() ?? []).filter(
      (lease) => lease.active,
    );
    if (this.isScopeDeletionBlocking(lifecycleKey)) {
      throw new ChatScopeDeletingError();
    }
    this.activeScopeOperations.set(
      lifecycleKey,
      (this.activeScopeOperations.get(lifecycleKey) ?? 0) + 1,
    );
    const lease: ScopeActivityLease = { lifecycleKey, active: true };
    try {
      return await this.scopeActivityLeases.run(
        [...inheritedLeases, lease],
        operation,
      );
    } finally {
      lease.active = false;
      const remaining = (this.activeScopeOperations.get(lifecycleKey) ?? 1) - 1;
      if (remaining > 0) {
        this.activeScopeOperations.set(lifecycleKey, remaining);
      } else {
        this.activeScopeOperations.delete(lifecycleKey);
        const waiters = this.scopeOperationDrainWaiters.get(lifecycleKey);
        this.scopeOperationDrainWaiters.delete(lifecycleKey);
        waiters?.forEach((resolve) => resolve());
      }
    }
  }

  private isScopeDeletionBlocking(lifecycleKey: string): boolean {
    const reviewPrefix = `${CODE_REVIEW_CHAT_PROJECT_ID}\u0000`;
    if (lifecycleKey.startsWith(reviewPrefix))
      noteCodeReviewNamespaceEffect('mutation');
    const retiringReview =
      lifecycleKey.startsWith(reviewPrefix) &&
      isCodeReviewTargetRetiringSync(lifecycleKey.slice(reviewPrefix.length));
    if (!this.deletingScopeIds.has(lifecycleKey) && !retiringReview) {
      return false;
    }
    return !(this.scopeActivityLeases.getStore() ?? []).some(
      (lease) => lease.active && lease.lifecycleKey === lifecycleKey,
    );
  }

  private waitForScopeActivityDrain(lifecycleKey: string): Promise<void> {
    if (!this.activeScopeOperations.has(lifecycleKey)) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      const waiters =
        this.scopeOperationDrainWaiters.get(lifecycleKey) ?? new Set();
      waiters.add(resolve);
      this.scopeOperationDrainWaiters.set(lifecycleKey, waiters);
    });
  }

  public async runWithScopeDeletionLifecycle<T>(
    scope: ChatScopeKey,
    operation: () => Promise<T>,
  ): Promise<T> {
    this.refuseScopeWritesUnderDaemonRoute(scope);
    return this.withScopeDeletionLifecycle(scope, operation);
  }

  public isDaemonScope(scope: ChatScopeKey): boolean {
    return this.scopeRoute.isDaemon(scope);
  }

  private refuseScopeWritesUnderDaemonRoute(
    ...scopes: readonly ChatScopeKey[]
  ): void {
    if (scopes.some((scope) => this.scopeRoute.isDaemon(scope)))
      throw chatScopeWritesUnservedError();
  }

  private async withScopeDeletionLifecycle<T>(
    scope: ChatScopeKey,
    operation: () => Promise<T>,
  ): Promise<T> {
    if (scope.projectId === CODE_REVIEW_CHAT_PROJECT_ID)
      noteCodeReviewNamespaceEffect('cleanup');
    const lifecycleKey = chatScopeLifecycleKey(scope);
    this.deletingScopeIds.set(
      lifecycleKey,
      (this.deletingScopeIds.get(lifecycleKey) ?? 0) + 1,
    );
    try {
      await this.waitForScopeActivityDrain(lifecycleKey);
      return this.scopeRoute.isDaemon(scope)
        ? await this.scopeRoute.withFence(scope, 'service', operation)
        : await operation();
    } finally {
      const remaining = (this.deletingScopeIds.get(lifecycleKey) ?? 1) - 1;
      if (remaining <= 0) {
        this.deletingScopeIds.delete(lifecycleKey);
      } else {
        this.deletingScopeIds.set(lifecycleKey, remaining);
      }
    }
  }

  public async runWithScopeDeletion<T>(
    scope: ChatScopeKey,
    operation: () => Promise<T>,
  ): Promise<T> {
    return this.runWithScopeDeletionLifecycle(scope, async () => {
      return this.repository.runWithScopeDeletion(scope, async () => {
        return operation();
      });
    });
  }

  public async deleteScope(scope: ChatScopeKey): Promise<void> {
    if (this.scopeRoute.isDaemon(scope)) {
      let wiped = false;
      try {
        await this.withScopeDeletionLifecycle(scope, async () => {
          const removed = await this.scopeRoute.wipe(scope);
          wiped = true;
          this.noteScopeRemovedTabs(scope, new Set(removed));
        });
      } catch (error) {
        if (!wiped) throw error;
        logMainProcessWarn(
          '[chat-state] Ending the service fence after a confirmed scope wipe failed',
          error,
        );
      } finally {
        if (wiped) await this.revokeScopeSecrets(scope);
      }
      return;
    }
    await this.runWithScopeDeletion(scope, async () => {
      const { isRegistryPrimaryChat, PrimaryChatProtectedError } =
        await import('../bots/primary-chat');
      const removedTabIds = new Set<string>();
      await this.repository.getRevision(scope);
      if (!this.repository.isAbsentScope(scope))
        await this.repository.transactWith(
          scope,
          (current) => {
            if (
              current.tabsFile.tabs.some((tab) =>
                isRegistryPrimaryChat(
                  scope.projectId,
                  scope.worktreeId,
                  tab.id,
                ),
              )
            )
              throw new PrimaryChatProtectedError('delete');
            for (const tab of current.tabsFile.tabs) removedTabIds.add(tab.id);
            return [
              ...current.tabsFile.tabs.map((tab): ChatCoreMutation => ({
                type: 'tab.removed',
                tabId: tab.id,
              })),
              ...current.archivesFile.archived.map(
                (entry): ChatCoreMutation => ({
                  type: 'archive.removed',
                  archiveEntryId: entry.tab.id,
                  chatId: entry.tab.id,
                }),
              ),
            ];
          },
          {
            source: 'migration',
            mutationId: `scope-delete:${scope.projectId}:${scope.worktreeId}`,
            checkpoint: true,
            allowDuringScopeDeletion: true,
            allowPrimaryScopeDeletion: true,
          },
        );
      await this.repository.deleteEmptyScope(scope);
      this.noteScopeRemovedTabs(scope, removedTabIds);
    });
    await this.revokeScopeSecrets(scope);
  }

  private noteScopeRemovedTabs(
    scope: ChatScopeKey,
    removedTabIds: Set<string>,
  ): void {
    const key = `${scope.projectId}\u0000${scope.worktreeId}`;
    const active = this.activeChatTabsProjections.get(key);
    if (
      active?.generation === (this.projectionGenerationByScope.get(key) ?? 0)
    ) {
      active.projection.changedTabIds.forEach((id) => removedTabIds.add(id));
      active.projection.removedTabIds.forEach((id) => removedTabIds.add(id));
    }
    this.scopesAwaitingProjectionReadmission
      .get(key)
      ?.forEach((id) => removedTabIds.add(id));
    this.scopesAwaitingProjectionReadmission.set(key, removedTabIds);
  }

  private async createTab(
    scope: ChatScopeKey,
    envelope: ChatCommandEnvelope,
    file: boolean,
    canCommitCreate?: () => boolean,
    preserveActiveTab?: true,
    prepareCreateTab?: ChatCommandExecutionOptions['prepareCreateTab'],
    verifyCanCommitCreate?: ChatCommandExecutionOptions['verifyCanCommitCreate'],
    remoteCaller = false,
    legacyCodexEffort = false,
    beforeCommit?: ChatSendBeforeCommitCheck,
  ): Promise<ChatCommandResult> {
    let command = envelope.command;
    let onCommitted: (() => void) | undefined;
    const createRequestFingerprint =
      !file && command.type === 'chat.create_tab' && prepareCreateTab
        ? createTabRequestFingerprint(command)
        : undefined;
    if (!file && command.type === 'chat.create_tab' && prepareCreateTab) {
      if (canCommitCreate?.() === false)
        throw new ChatSendAuthorizationRevokedError(
          'The paired session no longer authorizes this chat creation.',
        );
      beforeCommit?.();
      const prepared = await prepareCreateTab(scope, command);
      if (canCommitCreate?.() === false)
        throw new ChatSendAuthorizationRevokedError(
          'The paired session no longer authorizes this chat creation.',
        );
      beforeCommit?.();
      if (prepared.outcome === 'rejected') {
        const revision = await this.repository
          .getRevision(scope)
          .catch(() => 0);
        return commandResult(envelope, revision, 'rejected', {
          reason: prepared.reason,
        });
      }
      command = prepared.command;
      onCommitted = prepared.onCommitted;
    }
    const tabId = 'tabId' in command ? command.tabId : '';
    const createdAt = new Date(this.now()).toISOString();
    const invalidSeed =
      command.type === 'chat.create_tab' &&
      command.seedTab !== undefined &&
      (command.seedTab.id !== command.tabId ||
        !isPersistedChatTab(command.seedTab) ||
        Object.prototype.hasOwnProperty.call(command.seedTab, 'role'));
    if (invalidSeed) {
      const revision = await this.repository.getRevision(scope);
      return commandResult(envelope, revision, 'rejected', {
        reason: 'The seeded chat tab is invalid or has a mismatched id',
      });
    }
    const tab =
      file && command.type === 'chat.create_file_tab'
        ? createPersistedFileTab({
            id: command.tabId,
            filePath: command.filePath,
            createdAt,
            ...(command.title ? { title: command.title } : {}),
            ...(command.viewMode ? { viewMode: command.viewMode } : {}),
            ...(command.pinned ? { pinned: true } : {}),
          })
        : command.type === 'chat.create_tab'
          ? persistedChatTabFromCreateCommand(
              command,
              createdAt,
              scope.projectId,
              remoteCaller,
            )
          : undefined;
    if (!tab) {
      const revision = await this.repository.getRevision(scope);
      return commandResult(envelope, revision, 'rejected');
    }
    if (legacyCodexEffort && hasPersistentEffort(tab))
      throw new LegacyEffortRefusal();
    const verifyPersistent = hasPersistentEffort(tab)
      ? await preparePersistentSettings(scope, tab.id, tab)
      : undefined;
    const starter = command.type === 'chat.create_tab' && command.starter;
    let existingChatId: string | undefined;
    const assertVerifiedCreateCommit = async (): Promise<void> => {
      if (canCommitCreate?.() === false)
        throw new ChatSendAuthorizationRevokedError(
          'The paired session no longer authorizes this chat creation.',
        );
      beforeCommit?.();
      if (verifyCanCommitCreate) {
        const refusal = await verifyCanCommitCreate();
        if (refusal) throw new ChatSendAuthorizationRevokedError(refusal);
      }
      beforeCommit?.();
    };
    const commit = await this.repository.transactWith(
      scope,
      async (current, _revision, context) => {
        await assertVerifiedCreateCommit();
        existingChatId = undefined;
        if (current.tabsFile.tabs.some((candidate) => candidate.id === tabId)) {
          return [];
        }
        if (context.hasRemovedTab(tabId)) {
          return [];
        }
        if (starter) {
          existingChatId = current.tabsFile.tabs.find(
            (candidate) => (candidate.kind ?? 'chat') === 'chat',
          )?.id;
          if (existingChatId !== undefined) return [];
        }
        const mutations: ChatCoreMutation[] = [{ type: 'tab.created', tab }];
        const opensBehind =
          (command.type === 'chat.create_file_tab' &&
            command.activate === false) ||
          (command.type === 'chat.create_tab' &&
            command.activate === false &&
            Boolean(current.tabsFile.activeTabId));
        if (
          (!preserveActiveTab || !current.tabsFile.activeTabId) &&
          !opensBehind
        )
          mutations.push({ type: 'tab.active_changed', activeTabId: tab.id });
        return mutations;
      },
      {
        source: 'renderer-command',
        mutationId: envelope.commandId,
        commandResult: {
          commandId: envelope.commandId,
          outcome: 'applied',
          entityId: tab.id,
          ...(createRequestFingerprint ? { createRequestFingerprint } : {}),
        },
        ...expectedRevisionOption(envelope),
        ...(verifyCanCommitCreate
          ? {
              preparePublish: assertVerifiedCreateCommit,
            }
          : {}),
        ...(canCommitCreate || beforeCommit || verifyPersistent
          ? {
              beforePublish: (): void => {
                if (canCommitCreate?.() === false)
                  throw new ChatSendAuthorizationRevokedError(
                    'The paired session no longer authorizes this chat creation.',
                  );
                beforeCommit?.();
                verifyPersistent?.();
              },
            }
          : {}),
      },
    );
    const tabExists = commit.state.tabsFile.tabs.some(
      (candidate) => candidate.id === tabId,
    );
    if (!tabExists && existingChatId !== undefined) {
      return commandResult(envelope, commit.revision, 'already_applied', {
        entityId: existingChatId,
        reason: 'The scope already has a chat',
      });
    }
    const outcome: ChatCommandResult['outcome'] = !tabExists
      ? 'not_found'
      : commit.applied
        ? 'applied'
        : 'already_applied';
    if (outcome === 'applied') onCommitted?.();
    return commandResult(
      envelope,
      commit.revision,
      outcome,
      outcome === 'not_found'
        ? { reason: 'The tab id is tombstoned' }
        : { entityId: tab.id },
    );
  }

  private async activateTab(
    scope: ChatScopeKey,
    envelope: ChatCommandEnvelope,
    tabId: string,
  ): Promise<ChatCommandResult> {
    let outcome: ChatCommandResult['outcome'] = 'applied';
    try {
      const commit = await this.repository.transactWith(
        scope,
        (current) => {
          const target = current.tabsFile.tabs.find((tab) => tab.id === tabId);
          if (!target) {
            outcome = 'not_found';
            return [];
          }
          const currentActive = current.tabsFile.tabs.find(
            (tab) => tab.id === current.tabsFile.activeTabId,
          );
          const lastActiveEditableChatId = isEditablePersistedChatTab(target)
            ? target.id
            : isEditablePersistedChatTab(currentActive)
              ? currentActive?.id
              : current.tabsFile.lastActiveEditableChatId;
          const lastActiveChatProvider =
            persistedTabProvider(target) ??
            persistedTabProvider(currentActive) ??
            current.tabsFile.lastActiveChatProvider;
          return [
            {
              type: 'tab.active_changed',
              activeTabId: tabId,
              ...(lastActiveEditableChatId ? { lastActiveEditableChatId } : {}),
              ...(lastActiveChatProvider ? { lastActiveChatProvider } : {}),
            },
          ];
        },
        {
          source: 'renderer-command',
          mutationId: envelope.commandId,
          commandResult: {
            commandId: envelope.commandId,
            outcome: 'applied',
            entityId: tabId,
          },
          ...expectedRevisionOption(envelope),
        },
      );
      if (!commit.applied && outcome === 'applied') {
        outcome = 'already_applied';
      }
      return commandResult(envelope, commit.revision, outcome, {
        entityId: tabId,
      });
    } catch (error) {
      const revision = await this.repository.getRevision(scope);
      return commandResult(
        envelope,
        revision,
        error instanceof ChatStateRevisionConflictError
          ? 'conflict'
          : 'rejected',
        { reason: error instanceof Error ? error.message : String(error) },
      );
    }
  }

  private async preparePersistentTabWrite(
    scope: ChatScopeKey,
    tabId: string,
    project: (tab: PersistedChatTab) => PersistedChatTab | undefined,
  ): Promise<
    Awaited<ReturnType<typeof preparePersistentSettings>> | undefined
  > {
    const state = await this.repository.getCommittedStateAt(scope, 0);
    const tab = state.tabsFile.tabs.find((candidate) => candidate.id === tabId);
    const next = tab && project(tab);
    return next && hasPersistentEffort(next)
      ? preparePersistentSettings(scope, tabId, next)
      : undefined;
  }

  private async patchTabSettings(
    scope: ChatScopeKey,
    envelope: ChatCommandEnvelope,
    sent: Extract<ChatCommand, { type: 'chat.patch_tab_settings' }>,
    options: TrustedChatCommandExecutionOptions = {},
  ): Promise<ChatCommandResult> {
    const { pendingPlanExit: sentExit, ...withoutExit } = sent.patch;
    const command: typeof sent =
      sentExit === null &&
      options.remoteController === true &&
      sent.expectedPendingPlanExitRequestId === undefined
        ? { ...sent, patch: withoutExit }
        : sent;
    if (Object.prototype.hasOwnProperty.call(command.patch, 'approvalMode')) {
      return commandResult(
        envelope,
        await this.repository.getRevision(scope),
        'rejected',
        {
          reason: 'Approval mode changes only through chat.set_approval_mode.',
        },
      );
    }
    if (Object.prototype.hasOwnProperty.call(command.patch, 'role')) {
      return commandResult(
        envelope,
        await this.repository.getRevision(scope),
        'rejected',
        { reason: 'The Primary chat role is main-owned metadata.' },
      );
    }
    if (
      Object.prototype.hasOwnProperty.call(command.patch, 'autoArchiveTurnId')
    )
      return commandResult(
        envelope,
        await this.repository.getRevision(scope),
        'rejected',
        { reason: 'Main records the turn that owns the auto-archive marker.' },
      );
    if (command.patch.autoArchive === true)
      await this.turnHandoff
        .flush({ ...scope, chatId: command.tabId })
        .catch((error: unknown) => {
          logMainProcessWarn(
            '[chat-state] Turn state could not commit before an auto-archive marker:',
            error instanceof Error ? error.message : String(error),
          );
        });
    const terminalRuns =
      options.remoteController === true &&
      (command.patch.modelConfig !== undefined ||
        command.patch.thinkingLevel !== undefined) &&
      (await import('../integration/claude-terminal-session-service'))
        .getClaudeTerminalSessionService()
        .runsLiveTerminal(scope.projectId, scope.worktreeId, command.tabId);
    const remotePlanLink =
      options.remoteController === true &&
      typeof command.patch.trackedPlanId === 'string'
        ? command.patch.trackedPlanId
        : undefined;
    const remotePlanSaved =
      remotePlanLink !== undefined &&
      command.expectedPendingPlanExitRequestId !== undefined &&
      (await this.planHasProposalRequest({
        ...scope,
        planId: remotePlanLink,
        proposalRequestId: command.expectedPendingPlanExitRequestId,
      }).catch(() => false));
    const remoteInstructions =
      options.remoteController === true &&
      command.patch.pendingSystemInstructions !== undefined;
    let hostInstructions: PendingSystemInstruction[] | undefined;
    let linkedPlan: string | undefined;
    const linkPlan = command.patch.trackedPlanId;
    const sentRevision = command.patch.latestRevisionNumber;
    const savedRevision =
      typeof linkPlan === 'string' &&
      typeof sentRevision === 'number' &&
      command.expectedPendingPlanExitRequestId !== undefined &&
      command.patch.trackedPlanReviewStatus === 'pending'
        ? await this.planLatestRevision({ ...scope, planId: linkPlan }).catch(
            () => undefined,
          )
        : undefined;
    const linkedRevision =
      savedRevision !== undefined &&
      typeof sentRevision === 'number' &&
      savedRevision > sentRevision
        ? savedRevision
        : undefined;
    let outcome: ChatCommandResult['outcome'] = 'applied';
    let reason: string | null = null;
    let remoteSelections: ChatTabPluginSelections | undefined;
    let patchedRequestId: string | undefined;
    try {
      const { patch } = command;
      const changesSelection =
        hasPersistentEffort(patch) ||
        patch.modelConfig === null ||
        patch.modelSelectionMode !== undefined ||
        patch.model !== undefined ||
        patch.providerType !== undefined ||
        patch.aiCreditsRouting !== undefined ||
        patch.subscriptionBillingOverride !== undefined;
      const verifyPersistent =
        changesSelection && !options.legacyCodexEffort
          ? await this.preparePersistentTabWrite(scope, command.tabId, (tab) =>
              applySettingsPatch(tab, patch),
            )
          : undefined;
      const settings = settingsCommitGuard(options);
      const publish = workflowSettingsPublishGuard(
        envelope,
        pendingWindowMessage() === envelope.commandId
          ? {
              beforePublish: (): void => {
                settings.beforePublish?.();
                checkWindowSend(envelope.commandId, true);
              },
            }
          : settings,
      );
      const commit = await this.repository.transactWith(
        scope,
        (current) => {
          const tab = current.tabsFile.tabs.find(
            (candidate) => candidate.id === command.tabId,
          );
          if (!tab) {
            outcome = 'not_found';
            return [];
          }
          if (
            options.legacyCodexEffort &&
            (command.patch.modelConfig === null ||
              command.patch.modelConfig?.thinkingLevel !== undefined ||
              command.patch.thinkingLevel !== undefined ||
              command.patch.modelSelectionMode === 'auto') &&
            (hasPersistentEffort(tab) || hasPersistentEffort(command.patch))
          ) {
            outcome = 'rejected';
            reason = LEGACY_PERSISTENT_EFFORT_REFUSAL;
            return [];
          }
          if (changesSelection) {
            const next = applySettingsPatch(tab, patch);
            if (hasPersistentEffort(next)) {
              if (options.legacyCodexEffort) throw new LegacyEffortRefusal();
              assertPersistentSelection(next);
              if (!verifyPersistent) throw new PersistentSettingsRefusal();
              verifyPersistent(next);
            } else if (verifyPersistent) {
              throw new PersistentSettingsRefusal();
            }
          }
          if (
            options.remoteController === true &&
            command.patch.modelSelectionMode === 'auto'
          ) {
            reason = remoteAutoTurnOnRefusal(tab);
            if (reason !== null) {
              outcome = 'rejected';
              return [];
            }
          }
          if (options.remoteController === true) {
            reason = remoteModesRefusal(tab, command.patch, terminalRuns);
            if (reason !== null) {
              outcome = 'rejected';
              return [];
            }
          }
          const session = command.patch.sdkSessionId;
          if (
            options.remoteController === true &&
            session !== undefined &&
            (session ?? undefined) !== tab.sdkSessionId
          ) {
            reason = REMOTE_SESSION_REFUSAL;
            outcome = 'rejected';
            return [];
          }
          const snapshot = command.patch.globalInstructionsSnapshot;
          if (
            options.remoteController === true &&
            snapshot !== undefined &&
            (snapshot ?? undefined) !== tab.globalInstructionsSnapshot
          ) {
            reason = REMOTE_SNAPSHOT_REFUSAL;
            outcome = 'rejected';
            return [];
          }
          const link = command.patch.trackedPlanImplementation;
          if (link !== undefined && link !== null) {
            const prior = tab.trackedPlanImplementation;
            if (
              !TrackedPlanImplementationInputSchema.safeParse(link).success ||
              !prior ||
              prior.planId !== link.planId ||
              prior.revisionNumber !== link.revisionNumber ||
              prior.userMessageId !== link.userMessageId ||
              prior.startedAt !== link.startedAt
            ) {
              outcome = 'rejected';
              return [];
            }
          }
          const remoteResolution =
            options.remoteController === true &&
            command.expectedPendingPlanExitRequestId !== undefined;
          if (remoteResolution && tab.readOnly === true) {
            reason = REMOTE_READ_ONLY_CHAT_REFUSAL;
            outcome = 'rejected';
            return [];
          }
          if (
            command.expectedPendingPlanExitRequestId !== undefined &&
            (tab.pendingPlanExitRequestId !==
              command.expectedPendingPlanExitRequestId ||
              (tab.pendingPlanExit?.source === 'opencode' &&
                current.runtimeByChatId[command.tabId]?.activeTurn !==
                  undefined))
          ) {
            outcome = 'conflict';
            return [];
          }
          if (remoteResolution && !tab.pendingPlanExit) {
            outcome = 'conflict';
            return [];
          }
          const pendingExit = command.patch.pendingPlanExit;
          const pendingRequest = command.patch.pendingPlanExitRequestId;
          if (
            (options.remoteController === true &&
              ((typeof pendingRequest === 'string' &&
                pendingRequest !== tab.pendingPlanExitRequestId) ||
                (pendingExit !== undefined &&
                  pendingExit !== null &&
                  !sameChatStateValue(pendingExit, tab.pendingPlanExit)))) ||
            (remotePlanLink !== undefined &&
              remotePlanLink !== tab.trackedPlanId &&
              !remotePlanSaved)
          ) {
            reason = REMOTE_PLAN_LINK_REFUSAL;
            outcome = 'rejected';
            return [];
          }
          if (
            options.remoteController === true &&
            command.expectedPendingPlanExitRequestId === undefined &&
            ((pendingRequest !== undefined &&
              (pendingRequest ?? undefined) !== tab.pendingPlanExitRequestId) ||
              (pendingExit !== undefined &&
                !sameChatStateValue(
                  pendingExit ?? undefined,
                  tab.pendingPlanExit,
                )))
          ) {
            reason = REMOTE_UNGUARDED_PLAN_REFUSAL;
            outcome = 'rejected';
            return [];
          }
          const acceptedLink =
            command.expectedPendingPlanExitRequestId !== undefined &&
            remotePlanLink !== undefined &&
            (remotePlanLink === tab.trackedPlanId || remotePlanSaved);
          if (acceptedLink) linkedPlan = remotePlanLink;
          if (remoteInstructions && acceptedLink)
            hostInstructions = tab.pendingSystemInstructions ?? [];
          else if (remoteInstructions) {
            const sent = command.patch.pendingSystemInstructions ?? [];
            const current = tab.pendingSystemInstructions ?? [];
            if (
              sent.length !== current.length ||
              sent.some(
                (entry, index) =>
                  entry.id !== current[index]?.id ||
                  entry.text !== current[index]?.text,
              )
            ) {
              reason = REMOTE_INSTRUCTIONS_REFUSAL;
              outcome = 'rejected';
              return [];
            }
          }
          patchedRequestId = tab.pendingPlanExitRequestId;
          if (
            options.oneWindowController === true &&
            command.expectedPendingPlanExitRequestId !== undefined
          ) {
            reason = remotePlanApprovalRefusal(tab, command.patch);
            if (reason !== null) {
              outcome = 'rejected';
              return [];
            }
            if (tab.trackedPlanReviewStatus !== 'pending') {
              outcome = 'conflict';
              return [];
            }
          }
          if (
            command.expectedPendingPlanExitRequestId !== undefined &&
            command.patch.trackedPlanReviewStatus === 'approved' &&
            command.patch.latestRevisionNumber === undefined &&
            this.isProposalRevisionPending(
              scope,
              command.tabId,
              command.expectedPendingPlanExitRequestId,
            )
          ) {
            outcome = 'conflict';
            return [];
          }
          const reviewed = command.expectedTrackedPlanRevision;
          if (
            reviewed !== undefined &&
            (reviewed.planId !== tab.trackedPlanId ||
              reviewed.revisionNumber !== tab.latestRevisionNumber)
          ) {
            outcome = 'conflict';
            return [];
          }
          if (
            command.expectedPendingPlanExitRequestId !== undefined &&
            (command.patch.pendingPlanExit === null ||
              command.patch.pendingPlanExitRequestId === null ||
              command.patch.planMode === false ||
              command.patch.trackedPlanReviewStatus === 'approved' ||
              command.patch.trackedPlanReviewStatus === 'dismissed') &&
            isPlanProposal({
              ...tab.pendingPlanExit,
              source: tab.pendingPlanExit?.source ?? tab.trackedPlanSource,
            }) &&
            ['starting', 'streaming', 'awaiting_input', 'completing'].includes(
              current.runtimeByChatId[command.tabId]?.status ?? 'idle',
            )
          ) {
            outcome = 'conflict';
            return [];
          }
          if (
            command.expectedPluginSelections !== undefined &&
            !sameChatStateValue(
              normalizePluginSelections(tab.pluginSelections),
              normalizePluginSelections(command.expectedPluginSelections),
            )
          ) {
            outcome = 'conflict';
            return [];
          }
          const mutations: ChatCoreMutation[] = [
            {
              type: 'tab.metadata_patched',
              tabId: command.tabId,
              patch: {
                ...command.patch,
                ...(hostInstructions
                  ? { pendingSystemInstructions: hostInstructions }
                  : {}),
                ...(linkedRevision === undefined
                  ? {}
                  : { latestRevisionNumber: linkedRevision }),
                ...(command.patch.pluginSelections &&
                options.remoteController === true
                  ? {
                      pluginSelections: (remoteSelections =
                        withSavedRemoteSelectionFields(
                          command.patch.pluginSelections,
                          tab.pluginSelections,
                        )),
                    }
                  : {}),
                ...autoArchiveOwnerPatch(
                  command.patch.autoArchive,
                  this.turnHandoff.getState({ ...scope, chatId: tab.id }) ??
                    current.runtimeByChatId[tab.id]?.turn,
                ),
                ...(command.patch.customTitle?.trim() ||
                (command.patch.customTitle === null && tab.customTitle?.trim())
                  ? { automaticTitleState: 'closed' as const }
                  : {}),
              },
            },
          ];
          if (
            isPipelineEditorTurnTarget(scope.projectId, scope.worktreeId) &&
            command.patch.pinned !== undefined &&
            command.patch.pinned !== (tab.pinned === true)
          ) {
            const otherTabs = current.tabsFile.tabs.filter(
              ({ id }) => id !== tab.id,
            );
            mutations.push({
              type: 'tab.order_changed',
              tabIds: [
                ...otherTabs
                  .filter(({ pinned }) => pinned === true)
                  .map(({ id }) => id),
                tab.id,
                ...otherTabs
                  .filter(({ pinned }) => pinned !== true)
                  .map(({ id }) => id),
              ],
            });
          }
          const restart = sessionRestartInfoMessage(
            tab,
            command.patch,
            () => ({ id: this.createId(), timestamp: this.now() }),
            getProviderForModel,
          );
          if (restart)
            mutations.push({
              type: 'message.upserted',
              chatId: tab.id,
              message: restart,
            });
          return mutations;
        },
        {
          source: 'renderer-command',
          mutationId: envelope.commandId,
          commandResult: {
            commandId: envelope.commandId,
            outcome: 'applied',
            entityId: command.tabId,
          },
          ...withPersistentPublication(publish, verifyPersistent),
          ...expectedRevisionOption(envelope),
        },
      );
      if (!commit.applied && outcome === 'applied') {
        outcome = 'already_applied';
      }
      if (outcome === 'applied' && linkedPlan !== undefined) {
        const planId = linkedPlan;
        const canWrite = (): boolean => options.canCommitSettings?.() !== false;
        const built = canWrite()
          ? await this.planFileInstruction({
              ...scope,
              planId,
              canWrite,
            }).catch(() => null)
          : null;
        const added =
          built !== null &&
          (await this.updateCompatibilityTab(
            scope,
            command.tabId,
            (tab) =>
              tab.trackedPlanId === planId &&
              tab.pendingPlanExitRequestId ===
                command.expectedPendingPlanExitRequestId
                ? {
                    ...tab,
                    pendingSystemInstructions: [
                      ...(tab.pendingSystemInstructions ?? []).filter(
                        (entry) => entry.id !== built.id,
                      ),
                      built,
                    ],
                  }
                : null,
            undefined,
            { metadataOnly: true, ...settingsCommitGuard(options) },
          ).then(
            ({ updated }) => updated,
            () => false,
          ));
        if (!added)
          logMainProcessWarn(
            '[chat-state] A remote plan link has no plan instruction',
            { built: built !== null },
          );
      }
      const chatKey = proposalChatKey(scope, command.tabId);
      if (
        outcome === 'applied' &&
        patchedRequestId !== undefined &&
        (command.patch.latestRevisionNumber !== undefined ||
          command.patch.pendingPlanExitRequestId === null)
      ) {
        if (this.proposalRevisionPending.get(chatKey) === patchedRequestId) {
          this.proposalRevisionPending.delete(chatKey);
          requestDesktopSessionSnapshotInvalidation('chat.plan-revision-ready');
        }
      }
      if (outcome === 'applied' && remoteSelections !== undefined) {
        const { getChatQueueService } = await import('./chat-queue-service');
        getChatQueueService().updateQueuedPluginSelections(
          { ...scope, chatId: command.tabId },
          remoteSelections,
          undefined,
        );
      }
      return commandResult(envelope, commit.revision, outcome, {
        entityId: command.tabId,
        ...(reason === null ? {} : { reason }),
      });
    } catch (error) {
      if (error instanceof ChatSendCommitRefusedError) throw error;
      const revision = await this.repository.getRevision(scope);
      return commandResult(
        envelope,
        revision,
        error instanceof ChatStateRevisionConflictError ||
          error instanceof WorkflowSettingsPublicationConflictError
          ? 'conflict'
          : 'rejected',
        { reason: error instanceof Error ? error.message : String(error) },
      );
    }
  }

  private async setApprovalMode(
    scope: ChatScopeKey,
    envelope: ChatCommandEnvelope,
    command: Extract<ChatCommand, { type: 'chat.set_approval_mode' }>,
  ): Promise<ChatCommandResult> {
    let outcome: ChatCommandResult['outcome'] = 'applied';
    try {
      const commit = await this.repository.transactWith(
        scope,
        (current) => {
          if (!current.tabsFile.tabs.some((tab) => tab.id === command.tabId)) {
            outcome = 'not_found';
            return [];
          }
          return [
            {
              type: 'tab.metadata_patched',
              tabId: command.tabId,
              patch: { approvalMode: command.approvalMode },
            },
          ];
        },
        {
          source: 'renderer-command',
          mutationId: envelope.commandId,
          commandResult: {
            commandId: envelope.commandId,
            outcome: 'applied',
            entityId: command.tabId,
          },
          ...expectedRevisionOption(envelope),
        },
      );
      if (!commit.applied && outcome === 'applied') {
        outcome = 'already_applied';
      }
      return commandResult(envelope, commit.revision, outcome, {
        entityId: command.tabId,
      });
    } catch (error) {
      const revision = await this.repository.getRevision(scope);
      return commandResult(
        envelope,
        revision,
        error instanceof ChatStateRevisionConflictError
          ? 'conflict'
          : 'rejected',
        { reason: error instanceof Error ? error.message : String(error) },
      );
    }
  }

  private async patchWholeTab(
    scope: ChatScopeKey,
    envelope: ChatCommandEnvelope,
    tabId: string,
    patch: (
      tab: PersistedChatTab,
      runtime?: ChatRuntimeState,
    ) => PersistedChatTab,
    publishGuard: {
      preparePublish?: () => Promise<void>;
      beforePublish?: () => void;
    } = {},
  ): Promise<ChatCommandResult> {
    try {
      const commit = await this.repository.transactWith(
        scope,
        (current) => {
          const tab = current.tabsFile.tabs.find(
            (candidate) => candidate.id === tabId,
          );
          return tab
            ? [
                {
                  type: 'tab.created',
                  tab: patch(tab, current.runtimeByChatId[tabId]),
                },
              ]
            : [];
        },
        {
          ...{
            source: 'renderer-command',
            mutationId: envelope.commandId,
            commandResult: {
              commandId: envelope.commandId,
              outcome: 'applied',
              entityId: tabId,
            },
            ...publishGuard,
            ...expectedRevisionOption(envelope),
          },
          chatIds: [tabId],
        },
      );
      if (
        !commit.state.tabsFile.tabs.some((candidate) => candidate.id === tabId)
      ) {
        return commandResult(envelope, commit.revision, 'already_applied');
      }
      return commandResult(envelope, commit.revision, 'applied', {
        entityId: tabId,
      });
    } catch (error) {
      if (error instanceof ChatSendCommitRefusedError) throw error;
      const revision = await this.repository.getRevision(scope);
      return commandResult(
        envelope,
        revision,
        error instanceof ChatStateRevisionConflictError ||
          error instanceof WorkflowSettingsPublicationConflictError
          ? 'conflict'
          : 'rejected',
        { reason: error instanceof Error ? error.message : String(error) },
      );
    }
  }

  private async setModel(
    scope: ChatScopeKey,
    envelope: ChatCommandEnvelope,
    options: TrustedChatCommandExecutionOptions = {},
  ): Promise<ChatCommandResult> {
    const command = envelope.command;
    if (command.type !== 'chat.set_model') {
      return commandResult(
        envelope,
        await this.repository.getRevision(scope),
        'rejected',
      );
    }
    if (command.autoRoutedMessageId !== undefined) {
      validateId(command.autoRoutedMessageId, 'auto-routed message id');
    }
    if (command.notice) {
      validateId(command.notice.id, 'model change notice id');
      if (
        !Number.isFinite(command.notice.timestamp) ||
        !command.notice.text.trim()
      ) {
        return commandResult(
          envelope,
          await this.repository.getRevision(scope),
          'rejected',
          { reason: 'Invalid model change notice' },
        );
      }
    }
    const settings = command.settings;
    const verifyPersistent =
      settings && hasPersistentEffort(settings) && !options.legacyCodexEffort
        ? await this.preparePersistentTabWrite(scope, command.tabId, (tab) => {
            if (
              tab.model !== command.model ||
              (command.executionHarness && command.executionHarness !== 'codex')
            )
              return undefined;
            return {
              ...tab,
              providerType: command.providerType,
              modelConfig: settings.modelConfig,
              thinkingLevel: settings.thinkingLevel,
              modelSelectionMode: command.preserveModelSelectionMode
                ? tab.modelSelectionMode
                : undefined,
            };
          })
        : undefined;
    return this.patchWholeTab(
      scope,
      envelope,
      command.tabId,
      (tab, runtime) => {
        const currentProvider =
          tab.providerType ??
          (tab.model ? getProviderForModel(tab.model) : command.providerType);
        const currentHarness =
          tab.executionHarness ??
          (currentProvider === 'opencode' ? 'opencode' : undefined) ??
          (tab.model ? getExecutionHarnessForModel(tab.model) : undefined);
        const keptHarness = resolveChatModelChangeKeptHarness(
          tab,
          command.model,
          command.executionHarness,
        );
        const targetHarness =
          keptHarness ?? getExecutionHarnessForModel(command.model);
        return reduceChatSetModelTab({
          tab,
          command: {
            model: command.model,
            providerType: command.providerType,
            ...(command.executionHarness !== undefined
              ? { executionHarness: command.executionHarness }
              : {}),
            ...(command.settings !== undefined
              ? { settings: command.settings }
              : {}),
            ...(command.notice !== undefined ? { notice: command.notice } : {}),
            ...(command.preserveModelSelectionMode !== undefined
              ? {
                  preserveModelSelectionMode:
                    command.preserveModelSelectionMode,
                }
              : {}),
            ...(command.autoRoutedMessageId !== undefined
              ? { autoRoutedMessageId: command.autoRoutedMessageId }
              : {}),
          },
          guards: {
            ...(options.expectedProviderType !== undefined
              ? { expectedProviderType: options.expectedProviderType }
              : {}),
            ...(options.requireProviderSwitchConfirmation !== undefined
              ? {
                  requireProviderSwitchConfirmation:
                    options.requireProviderSwitchConfirmation,
                }
              : {}),
            ...(options.legacyCodexEffort !== undefined
              ? { legacyCodexEffort: options.legacyCodexEffort }
              : {}),
          },
          runtime: {
            hasActiveTurn: runtime?.activeTurn !== undefined,
            hasQueuedMessages: (runtime?.queuedMessageIds.length ?? 0) > 0,
            ...(runtime?.status !== undefined
              ? { status: runtime.status }
              : {}),
          },
          policy: {
            getProviderForModel,
            hasContinuationSession: hasChatContinuationSession,
            currentHarness,
            targetHarness,
            resolveSavedTargetHarness: () =>
              keptHarness ??
              resolveFreshPinHarness(command.model, { intent: 'model-change' }),
            supportsHarnessChoice: targetHarness
              ? supportsChatHarnessChoice(command.model, targetHarness)
              : false,
            isNativeOpenCodeCurrent: isNativeOpenCodeSelection(tab.model),
            isNativeOpenCodeNext: isNativeOpenCodeSelection(command.model),
            onLegacyCodexEffort: () => {
              throw new LegacyEffortRefusal();
            },
            verifyPersistent: (next) => {
              assertPersistentSelection(next);
              if (command.settings) {
                if (!verifyPersistent) throw new PersistentSettingsRefusal();
                verifyPersistent(next);
              }
            },
          },
        });
      },
      withPersistentPublication(
        workflowSettingsPublishGuard(
          envelope,
          modelChangePublishGuard(options),
        ),
        verifyPersistent,
      ),
    );
  }

  private async sendMessage(
    scope: ChatScopeKey,
    envelope: ChatCommandEnvelope,
    options: TrustedChatCommandExecutionOptions = {},
    questionSettlement?: QuestionSendSettlement,
  ): Promise<ChatCommandResult> {
    const retiredReason = retiredChatScopeReason(
      scope.projectId,
      scope.worktreeId,
    );
    if (retiredReason !== null)
      return commandResult(envelope, 0, 'rejected', { reason: retiredReason });
    const originalCommand = envelope.command;
    const command =
      originalCommand.type === 'chat.send_message'
        ? {
            ...originalCommand,
            ...(options.agentSent !== undefined
              ? { agentSent: options.agentSent }
              : {}),
            ...(options.remoteInput === true
              ? {
                  remoteInput: true as const,
                  ...(options.remoteSenderLabel
                    ? { remoteSenderLabel: options.remoteSenderLabel }
                    : {}),
                }
              : {}),
          }
        : originalCommand;
    if (command.type !== 'chat.send_message') {
      return commandResult(
        envelope,
        await this.repository.getRevision(scope),
        'rejected',
      );
    }
    validateId(command.chatId, 'chatId');
    validateId(command.userMessageId, 'userMessageId');
    const release = this.holdDispatch(
      chatRuntimeHostKey(scope, command.chatId),
    );
    return withLegacyChatMessageCommand(
      envelope,
      () =>
        this.sendAcceptedMessage(
          scope,
          envelope,
          command,
          options,
          questionSettlement,
        ),
      undefined,
      options,
    ).finally(release);
  }

  private holdDispatch(runtimeHostKey: string): () => void {
    this.dispatchesInFlight.set(
      runtimeHostKey,
      (this.dispatchesInFlight.get(runtimeHostKey) ?? 0) + 1,
    );
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      const remaining = (this.dispatchesInFlight.get(runtimeHostKey) ?? 1) - 1;
      if (remaining > 0) {
        this.dispatchesInFlight.set(runtimeHostKey, remaining);
      } else {
        this.dispatchesInFlight.delete(runtimeHostKey);
      }
    };
  }

  private async hasDurableAnswerOwnership(
    scope: ChatScopeKey,
    chatId: string,
    userMessageId: string,
  ): Promise<boolean> {
    try {
      const current = await this.repository.getState(scope, {
        chatIds: [chatId],
      });
      return hasDurableQuestionSendOwnership(current, chatId, userMessageId);
    } catch {
      return true;
    }
  }

  private async rejectRecoveredRemoteAdmission(
    scope: ChatScopeKey,
    chatId: string,
    request: ChatSendMessageRequest,
    commandId: string,
  ): Promise<void> {
    const { userMessageId, asyncQuestionId } = request;
    await this.repository.transactWith(
      scope,
      (current): ChatCoreMutation[] => {
        const runtime = current.runtimeByChatId[chatId];
        const next = removeAdmittingRuntimeEntry(runtime, userMessageId);
        const { pendingQuestions } = current.tabsFile;
        const ownsAnswer = pendingQuestions?.some(
          (question) =>
            question.requestId === asyncQuestionId &&
            'answerUserMessageId' in question &&
            question.answerUserMessageId === userMessageId,
        );
        const reopened =
          asyncQuestionId !== undefined && ownsAnswer === true
            ? reopenAsyncQuestionMutations(
                pendingQuestions,
                chatId,
                asyncQuestionId,
              )
            : [];
        return [
          ...(next && next !== runtime
            ? [{ type: 'runtime.patched' as const, chatId, runtime: next }]
            : [
                {
                  type: 'tab.metadata_patched' as const,
                  tabId: chatId,
                  patch: {},
                },
              ]),
          ...reopened,
        ];
      },
      {
        source: 'renderer-command',
        mutationId: `${chatId}:${commandId}:recovered-remote-rejected`,
        commandResult: {
          commandId,
          outcome: 'rejected',
          reason: CHAT_SEND_AUTHORIZATION_REVOKED_MESSAGE,
        },
        chatIds: [chatId],
      },
    );
  }

  private async retireQuestionSendAdmission(
    scope: ChatScopeKey,
    chatId: string,
    userMessageId: string,
    mutationId: string,
  ): Promise<void> {
    await this.repository.transactWith(
      scope,
      (current): ChatCoreMutation[] => {
        const runtime = current.runtimeByChatId[chatId];
        const next = removeAdmittingRuntimeEntry(runtime, userMessageId);
        return next && next !== runtime
          ? [{ type: 'runtime.patched', chatId, runtime: next }]
          : [];
      },
      {
        source: 'renderer-command',
        mutationId,
        chatIds: [chatId],
      },
    );
  }

  private async sendAcceptedMessage(
    scope: ChatScopeKey,
    envelope: ChatCommandEnvelope,
    command: Extract<
      ChatCommandEnvelope['command'],
      { type: 'chat.send_message' }
    >,
    options: TrustedChatCommandExecutionOptions,
    questionSettlement?: QuestionSendSettlement,
  ): Promise<ChatCommandResult> {
    const key = JSON.stringify([
      scope.projectId,
      scope.worktreeId,
      command.chatId,
      command.userMessageId,
    ]);
    let previous = this.acceptedSendsInFlight.get(key);
    while (previous) {
      try {
        await previous;
      } catch {}
      previous = this.acceptedSendsInFlight.get(key);
    }
    const send = this.sendAcceptedMessageOnce(
      scope,
      envelope,
      command,
      options,
      questionSettlement,
    );
    this.acceptedSendsInFlight.set(key, send);
    try {
      return await send;
    } finally {
      if (this.acceptedSendsInFlight.get(key) === send)
        this.acceptedSendsInFlight.delete(key);
    }
  }

  private async sendAcceptedMessageOnce(
    scope: ChatScopeKey,
    envelope: ChatCommandEnvelope,
    command: Extract<
      ChatCommandEnvelope['command'],
      { type: 'chat.send_message' }
    >,
    options: TrustedChatCommandExecutionOptions,
    questionSettlement?: QuestionSendSettlement,
  ): Promise<ChatCommandResult> {
    const asyncAnswer =
      questionSettlement?.kind === 'async' ? questionSettlement : undefined;
    const staleAnswer =
      questionSettlement?.kind === 'stale' ? questionSettlement : undefined;
    let staleQuestionAtAdmission: PersistedPendingQuestion | undefined;
    const implementation = command.trackedPlanImplementation;
    if (
      implementation !== undefined &&
      (!TrackedPlanImplementationInputSchema.safeParse(implementation)
        .success ||
        implementation.userMessageId !== command.userMessageId ||
        (command.planReviewApproval &&
          (command.planReviewApproval.planId !== implementation.planId ||
            command.planReviewApproval.revisionNumber !==
              implementation.revisionNumber)))
    )
      return commandResult(
        envelope,
        await this.repository.getRevision(scope),
        'rejected',
        { reason: 'Invalid plan implementation identity.' },
      );
    const trustedRequest: ChatSendMessageRequest = {
      projectId: scope.projectId,
      worktreeId: scope.worktreeId,
      chatId: command.chatId,
      userMessageId: command.userMessageId,
      text: command.text,
      agentSent: command.agentSent,
      agentSenderProvenance: command.agentSenderProvenance,
      hiddenContext: command.hiddenContext,
      agentSendSetup: command.agentSendSetup,
    };
    if (command.agentSendSetup) await agentSendTargetReadiness(trustedRequest);
    if (command.turnOverride) {
      const provenance = parseAgentSenderProvenance(
        command.agentSenderProvenance,
      );
      if (provenance?.sender.kind !== 'pipeline')
        throw new AgentSenderContextError(
          'validation_failed',
          'Only a pipeline send carries per-turn settings.',
        );
      if (
        'agentOrigin' in provenance &&
        provenance.agentOrigin &&
        changesAuthority(command.turnOverride)
      )
        throw new AgentSenderContextError(
          'authorization_conflict',
          'An agent-originated run cannot change the target chat’s model, plan mode, plugins or approvals.',
        );
    }
    if (command.automationDispatch) {
      const provenance = parseAgentSenderProvenance(
        command.agentSenderProvenance,
      );
      if (
        !provenance ||
        !isAutomationSend({
          automationDispatch: command.automationDispatch,
          agentSenderProvenance: provenance,
        })
      )
        throw new AgentSenderContextError(
          'validation_failed',
          'Only an automation’s own send carries automation dispatch facts.',
        );
    }
    if (
      command.systemInitiation &&
      (command.systemInitiation.origin.kind !== 'system' ||
        command.automationDispatch ||
        command.agentSent ||
        command.agentSenderProvenance ||
        command.remoteInput)
    )
      throw new AgentSenderContextError(
        'validation_failed',
        'Only a send main starts on its own carries a system initiation.',
      );
    command = withTurnOverrideTabSettings(command);
    if (
      command.agentSent ||
      command.agentSenderProvenance ||
      command.hiddenContext ||
      command.agentSendSetup
    )
      await revalidateAgentSenderRequest(trustedRequest);
    const stateBeforeAuthorization = await this.repository.getState(scope, {
      chatIds: [command.chatId],
    });
    const tabBeforeAuthorization = stateBeforeAuthorization.tabsFile.tabs.find(
      (candidate) => candidate.id === command.chatId,
    );
    const remoteCaller =
      options.canCommitSend !== undefined || options.remoteInput === true;
    let unownedPlan = false;
    if (
      implementation &&
      remoteCaller &&
      tabBeforeAuthorization?.trackedPlanImplementation?.userMessageId !==
        command.userMessageId &&
      tabBeforeAuthorization?.trackedPlanId !== implementation.planId
    ) {
      unownedPlan =
        tabBeforeAuthorization !== undefined &&
        tabBeforeAuthorization.trackedPlanId === undefined &&
        tabBeforeAuthorization.planMode !== true &&
        !scopeTracksPlan(
          await this.repository.getState(scope),
          implementation.planId,
        ) &&
        (await this.planCreatedOutsideChats({
          ...scope,
          planId: implementation.planId,
        }).catch(() => false));
      if (!unownedPlan)
        return commandResult(
          envelope,
          await this.repository.getRevision(scope),
          'rejected',
          { reason: REMOTE_OTHER_PLAN_REFUSAL },
        );
    }
    const storedModel =
      tabBeforeAuthorization?.kind === 'file'
        ? undefined
        : tabBeforeAuthorization?.model;
    const admissionTab =
      tabBeforeAuthorization && tabBeforeAuthorization.kind !== 'file'
        ? tabWithSendModel(tabBeforeAuthorization, command)
        : undefined;
    const sendModel =
      command.turnOverride?.model === undefined &&
      (command.modelSelectionMode ??
        tabBeforeAuthorization?.modelSelectionMode) === 'auto'
        ? undefined
        : await this.resolveSendModel(
            {
              ...scope,
              chatId: command.chatId,
              executionHarness:
                command.turnOverride?.executionHarness ??
                (command.turnOverride?.model
                  ? getExecutionHarnessForModel(command.turnOverride.model)
                  : admissionTab?.executionHarness),
            },
            storedModel,
            command.turnOverride?.model ?? command.model,
          );
    const requestedCommand = command;
    if (sendModel !== undefined) {
      command =
        command.turnOverride?.model !== undefined
          ? {
              ...command,
              turnOverride: { ...command.turnOverride, model: sendModel },
            }
          : {
              ...command,
              model: sendModel,
              providerType:
                getProviderForModel(sendModel) ?? command.providerType,
            };
    }
    const prompt =
      !questionSettlement &&
      isCodexPersistentComposerPrompt(command) &&
      admissionTab &&
      !isSendReplay(
        admissionTab,
        stateBeforeAuthorization.runtimeByChatId[command.chatId],
        command,
      )
        ? codexPersistentPromptText(command.text)
        : undefined;
    if (prompt !== undefined && admissionTab) {
      const override = await admitCodexPersistentPrompt(
        scope,
        command.chatId,
        {
          ...tabWithSendModel(admissionTab, command),
          modelSelectionMode:
            command.modelSelectionMode ?? admissionTab.modelSelectionMode,
        },
        prompt,
        options.legacyCodexEffort,
      );
      if (override) command = { ...command, ...override };
    }
    const verifyPrompt = persistentPromptProof(command);
    if (
      tabBeforeAuthorization &&
      tabBeforeAuthorization.kind !== 'file' &&
      tabBeforeAuthorization.readOnly !== true &&
      !tabBeforeAuthorization.messages.some(
        (message) => message.id === command.userMessageId,
      )
    ) {
      await this.authorizeSend({
        ...scope,
        tab: tabWithSendModel(tabBeforeAuthorization, command),
        ...(command.agentSenderProvenance ||
        (implementation &&
          (!remoteCaller ||
            tabBeforeAuthorization.trackedPlanImplementation?.userMessageId ===
              command.userMessageId))
          ? { allowTrustedTerminal: true }
          : {}),
      });
    }
    const pendingPlanReviewApproval =
      command.planReviewApproval &&
      !tabBeforeAuthorization?.messages.some(
        (message) => message.id === command.userMessageId,
      )
        ? command.planReviewApproval
        : undefined;
    if (pendingPlanReviewApproval) {
      if (
        questionSettlement ||
        command.planMode === true ||
        options.canCommitSend?.() === false ||
        !matchesOpenCodePlanReview(
          tabBeforeAuthorization,
          stateBeforeAuthorization.runtimeByChatId[command.chatId],
          pendingPlanReviewApproval,
        )
      ) {
        return commandResult(
          envelope,
          await this.repository.getRevision(scope),
          'rejected',
          {
            reason:
              'The plan review changed or the chat is busy. Review the current proposal before implementing it.',
          },
        );
      }
      checkWindowSend(command.userMessageId);
      if (
        !(await this.approvePlanReview({
          ...scope,
          chatId: command.chatId,
          planId: pendingPlanReviewApproval.planId,
          revisionNumber: pendingPlanReviewApproval.revisionNumber,
          approvedAt: new Date(this.now()).toISOString(),
        }))
      ) {
        return commandResult(
          envelope,
          await this.repository.getRevision(scope),
          'rejected',
          {
            reason:
              'The saved plan changed. Request a new proposal before implementing it.',
          },
        );
      }
    }
    const verifyAgentSelection =
      command.agentSenderProvenance &&
      !command.turnOverride &&
      admissionTab &&
      hasPersistentEffort(admissionTab) &&
      !isSendReplay(
        admissionTab,
        stateBeforeAuthorization.runtimeByChatId[command.chatId],
        command,
      )
        ? await preparePersistentSettings(scope, command.chatId, admissionTab)
        : undefined;
    const verifyPersistent =
      verifyPrompt ??
      verifyAgentSelection ??
      (command.modelConfig?.thinkingLevel === 'persistent' &&
      tabBeforeAuthorization &&
      !options.legacyCodexEffort
        ? await preparePersistentSettings(
            scope,
            command.chatId,
            applySettingsPatch(
              tabWithSendModel(tabBeforeAuthorization, command),
              {
                modelConfig: command.modelConfig,
                modelSelectionMode: command.modelSelectionMode,
              },
            ),
          )
        : undefined);
    const admissionDefault = chatSendAdmissionCheck({
      ...scope,
      chatId: command.chatId,
      userMessageId: command.userMessageId,
    })
      ? await readAdmissionDefault(scope)
      : undefined;
    const timestamp = this.now();
    const firstMessageTitle = initialChatTitle(command.text);
    let startsHeldTurn = false;
    let admissionCheck: ChatSendAdmissionCheck | undefined;
    let admittedApproval: ChatSendAdmittedApproval | undefined;
    let precommitResult:
      | {
          outcome: 'not_found' | 'already_applied' | 'rejected';
          reason?: string;
        }
      | undefined;
    let acceptedRequest: ChatSendMessageRequest | undefined;
    let implementationSource: PersistedChatTab['trackedPlanSource'];
    let previousPlanTracking: ChatTabMetadataPatch | undefined;
    let previousPlanReview: ChatTabMetadataPatch | undefined;
    let terminalCheckedTab: PersistedChatTab | undefined;
    const terminalTurnState =
      implementation && remoteCaller
        ? await claudeTerminalTurnStates()
        : undefined;
    const terminalDrives = (tab: PersistedChatTab | undefined): boolean =>
      terminalTurnState !== undefined &&
      tab !== undefined &&
      (isTerminalBackedClaudeTab(tab) ||
        isTerminalDrivenChat(
          tab,
          terminalTurnState({ ...scope, chatId: tab.id }),
        ));
    const commitSend = (): Promise<ChatStateCommit> =>
      this.repository.transactWith(
        scope,
        (current, _revision, transaction) => {
          if (options.portalSend) {
            const receipt = transaction.getRemoteControlSendReceipt(
              command.userMessageId,
            );
            if (receipt) {
              precommitResult = matchesRemoteControlSendReceipt(
                receipt,
                options.portalSend,
              )
                ? { outcome: 'already_applied' }
                : {
                    outcome: 'rejected',
                    reason:
                      'The logical portal send payload or target has changed.',
                  };
              return [];
            }
          }
          const persistedTab = current.tabsFile.tabs.find(
            (candidate) => candidate.id === command.chatId,
          );
          if (!persistedTab || persistedTab.kind === 'file') {
            precommitResult = { outcome: 'not_found' };
            return [];
          }
          const proposalMode = withRequiredCodexProposal(
            command,
            persistedTab,
          ).codexProposalMode;
          const tab = tabWithSendModel(
            persistedTab,
            requestedCommand.model === undefined &&
              persistedTab.model !== storedModel
              ? requestedCommand
              : command,
          );
          if (tab.readOnly) {
            precommitResult = {
              outcome: 'rejected',
              reason: 'Target chat is readonly',
            };
            return [];
          }
          if (
            options.legacyCodexEffort &&
            (hasPersistentEffort(persistedTab) ||
              hasPersistentEffort(command) ||
              hasPersistentEffort(command.turnOverride))
          ) {
            precommitResult = {
              outcome: 'rejected',
              reason: LEGACY_PERSISTENT_EFFORT_REFUSAL,
            };
            return [];
          }
          const questionId =
            staleAnswer?.question.requestId ?? asyncAnswer?.questionId;
          const question =
            questionId !== undefined
              ? (current.tabsFile.pendingQuestions ?? []).find(
                  (candidate) =>
                    candidate.chatId === tab.id &&
                    candidate.requestId === questionId,
                )
              : undefined;
          if (
            questionSettlement &&
            (!question || question.answeredAt !== undefined)
          ) {
            precommitResult = {
              outcome: question ? 'already_applied' : 'not_found',
            };
            return [];
          }
          if (staleAnswer) {
            if (isQuestionForOtherOwner(question)) {
              precommitResult = {
                outcome: 'rejected',
                reason: OTHER_QUESTION_OWNER_MESSAGE,
              };
              return [];
            }
            if (
              !question ||
              !isSamePersistedValue(question, staleAnswer.question) ||
              isPendingRequestOpen(question.requestId) ||
              isAskUserRequestCancelled(question.requestId)
            ) {
              precommitResult = { outcome: 'rejected' };
              return [];
            }
            staleQuestionAtAdmission = question;
          }
          const priorImplementation = tab.trackedPlanImplementation;
          if (
            implementation &&
            priorImplementation?.userMessageId === command.userMessageId
          ) {
            precommitResult = {
              outcome:
                priorImplementation.planId === implementation.planId &&
                priorImplementation.revisionNumber ===
                  implementation.revisionNumber &&
                priorImplementation.startedAt === implementation.startedAt
                  ? 'already_applied'
                  : 'rejected',
            };
            return [];
          }
          if (isSendReplay(tab, current.runtimeByChatId[tab.id], command)) {
            precommitResult = options.portalSend
              ? {
                  outcome: 'rejected',
                  reason:
                    'The message has no matching logical portal send receipt.',
                }
              : { outcome: 'already_applied' };
            return [];
          }
          terminalCheckedTab = tab;
          if (terminalDrives(tab)) {
            precommitResult = {
              outcome: 'rejected',
              reason:
                'Terminal-backed chats cannot be driven from the revisioned renderer.',
            };
            return [];
          }
          if (implementation) {
            const runtime = current.runtimeByChatId[tab.id];
            const busy =
              [
                'starting',
                'streaming',
                'awaiting_input',
                'completing',
                'queued',
              ].includes(runtime?.status ?? 'idle') ||
              (runtime?.queuedMessages?.length ?? 0) > 0;
            const anotherAttempt = current.tabsFile.tabs.some((candidate) => {
              const link = candidate.trackedPlanImplementation;
              const live = current.runtimeByChatId[candidate.id];
              return (
                link?.planId === implementation.planId &&
                link.revisionNumber === implementation.revisionNumber &&
                !link.outcome &&
                (live?.activeTurn?.userMessageId === link.userMessageId ||
                  live?.queuedMessages?.some(
                    ({ request }) =>
                      request.userMessageId === link.userMessageId,
                  ))
              );
            });
            const otherPlan =
              (remoteCaller &&
                tab.trackedPlanId !== implementation.planId &&
                !(
                  unownedPlan &&
                  tab.trackedPlanId === undefined &&
                  tab.planMode !== true &&
                  !scopeTracksPlan(current, implementation.planId)
                )) ||
              (options.oneWindowController === true &&
                (tab.planMode === true ||
                  tab.trackedPlanReviewStatus !== 'approved' ||
                  tab.latestRevisionNumber !== implementation.revisionNumber));
            if (
              busy ||
              anotherAttempt ||
              otherPlan ||
              tab.providerType === 'cursor' ||
              tab.executionHarness === 'cursor' ||
              implementationSource === undefined ||
              command.planMode === true ||
              questionSettlement
            ) {
              precommitResult = {
                outcome: 'rejected',
                reason:
                  'The plan implementation target is unavailable or busy.',
              };
              return [];
            }
          }
          if (options.canCommitSend?.() === false) {
            precommitResult = {
              outcome: 'rejected',
              reason: 'The paired session no longer authorizes this send.',
            };
            return [];
          }
          options.beforeCommit?.();
          if (transaction.hasRemovedMessage(command.userMessageId)) {
            precommitResult = {
              outcome: 'not_found',
              reason: 'The message id is tombstoned',
            };
            return [];
          }
          admissionCheck = chatSendAdmissionCheck({
            ...scope,
            chatId: tab.id,
            userMessageId: command.userMessageId,
          });
          const admissionRefusal = admissionCheck?.(tab);
          if (admissionRefusal !== undefined) {
            precommitResult = { outcome: 'rejected', reason: admissionRefusal };
            return [];
          }
          admittedApproval = admissionCheck
            ? admittedApprovalOf(tab, admissionDefault)
            : undefined;
          const approval = command.planReviewApproval;
          if (
            approval &&
            (questionSettlement ||
              command.planMode === true ||
              !matchesOpenCodePlanReview(
                tab,
                current.runtimeByChatId[tab.id],
                approval,
              ))
          ) {
            precommitResult = {
              outcome: 'rejected',
              reason:
                'The plan review changed or the chat is busy. Review the current proposal before implementing it.',
            };
            return [];
          }
          const answeredQuestion =
            question && questionSettlement
              ? {
                  ...question,
                  answers: questionSettlement.answers,
                  answeredAt: timestamp,
                  ...(asyncAnswer
                    ? { answerUserMessageId: command.userMessageId }
                    : {}),
                }
              : undefined;
          const acceptanceMutations: ChatCoreMutation[] = [
            ...(tab !== persistedTab
              ? [{ type: 'tab.created' as const, tab }]
              : []),
            ...(answeredQuestion
              ? [
                  {
                    type: 'pending_question.upserted' as const,
                    question: answeredQuestion,
                  },
                ]
              : []),
            ...(tab.messages.length === 0 &&
            hasPlaceholderChatTitle(tab.title) &&
            tab.title !== firstMessageTitle
              ? [
                  {
                    type: 'tab.created' as const,
                    tab: {
                      ...tab,
                      title: firstMessageTitle,
                      automaticTitleState:
                        tab.automaticTitleState === 'closed'
                          ? ('closed' as const)
                          : ('pending' as const),
                    },
                  },
                ]
              : []),
            ...(command.selectedRepoId !== undefined ||
            command.modelConfig !== undefined ||
            command.planMode !== undefined ||
            proposalMode !== undefined ||
            command.modelSelectionMode !== undefined
              ? [
                  {
                    type: 'tab.metadata_patched' as const,
                    tabId: tab.id,
                    patch: {
                      ...(command.selectedRepoId !== undefined
                        ? { selectedRepoId: command.selectedRepoId }
                        : {}),
                      ...(command.modelConfig !== undefined
                        ? { modelConfig: command.modelConfig }
                        : {}),
                      ...(command.planMode !== undefined
                        ? { planMode: command.planMode }
                        : {}),
                      ...(proposalMode !== undefined ? { proposalMode } : {}),
                      ...(command.modelSelectionMode !== undefined
                        ? { modelSelectionMode: command.modelSelectionMode }
                        : {}),
                    },
                  },
                ]
              : []),
            ...(approval
              ? [
                  {
                    type: 'tab.metadata_patched' as const,
                    tabId: tab.id,
                    patch: {
                      planMode: false,
                      pendingPlanExit: null,
                      pendingPlanExitRequestId: null,
                      trackedPlanReviewStatus: 'approved' as const,
                      hasOutstandingProposal: false,
                      planReviewAdmissionId: command.userMessageId,
                    },
                  },
                ]
              : []),
          ];
          if (approval)
            previousPlanReview = {
              planMode: tab.planMode ?? null,
              pendingPlanExit: tab.pendingPlanExit ?? null,
              pendingPlanExitRequestId: tab.pendingPlanExitRequestId ?? null,
              trackedPlanReviewStatus: tab.trackedPlanReviewStatus ?? null,
              hasOutstandingProposal: tab.hasOutstandingProposal ?? null,
              planReviewAdmissionId: null,
            };
          if (implementation)
            previousPlanTracking = {
              trackedPlanImplementation: tab.trackedPlanImplementation ?? null,
              trackedPlanId: tab.trackedPlanId ?? null,
              trackedPlanSource: tab.trackedPlanSource ?? null,
              trackedPlanReviewStatus: tab.trackedPlanReviewStatus ?? null,
              latestRevisionNumber: tab.latestRevisionNumber ?? null,
            };
          if (implementation)
            acceptanceMutations.push({
              type: 'tab.metadata_patched',
              tabId: tab.id,
              patch: {
                trackedPlanId: implementation.planId,
                trackedPlanSource: implementationSource,
                latestRevisionNumber: implementation.revisionNumber,
                trackedPlanReviewStatus: 'approved',
                trackedPlanImplementation: implementation,
              },
            });
          if (acceptanceMutations.length === 0) {
            acceptanceMutations.push({
              type: 'tab.metadata_patched',
              tabId: tab.id,
              patch: {},
            });
          }
          const acceptedTab = acceptanceMutations
            .reduce(applyMutation, current)
            .tabsFile.tabs.find((candidate) => candidate.id === tab.id);
          if (!acceptedTab || acceptedTab.kind === 'file') {
            throw new Error(
              `Accepted chat ${tab.id} is missing from its transaction`,
            );
          }
          if (
            prompt !== undefined &&
            !verifyPrompt &&
            isCodexPersistentSendRoute(acceptedTab)
          ) {
            if (options.legacyCodexEffort) throw new LegacyEffortRefusal();
            throw new PersistentSettingsRefusal();
          }
          verifyPrompt?.(acceptedTab);
          if (verifyAgentSelection) {
            if (!hasPersistentEffort(acceptedTab))
              throw new PersistentSettingsRefusal();
            verifyAgentSelection(acceptedTab);
          }
          if (hasPersistentEffort(acceptedTab))
            assertPersistentSelection(acceptedTab);
          if (command.modelConfig?.thinkingLevel === 'persistent') {
            if (!verifyPersistent) throw new PersistentSettingsRefusal();
            verifyPersistent(acceptedTab);
          }
          const request = {
            ...admittedSendRequest(scope, command, acceptedTab, {
              asyncAnswer,
              legacyCodexEffort: options.legacyCodexEffort,
            }),
            ...(admittedApproval ? { admittedApproval } : {}),
            ...(implementation
              ? { queuedPlanImplementation: true as const }
              : {}),
          };
          const persistent =
            hasPersistentEffort(request) ||
            hasPersistentEffort(request.turnOverride);
          if (
            persistent &&
            (request.modelSelectionMode === 'auto' ||
              !isCodexPersistentSendRoute({
                ...request,
                ...(request.turnOverride?.model
                  ? {
                      model: request.turnOverride.model,
                      providerType: request.turnOverride.providerType,
                      executionHarness: request.turnOverride.executionHarness,
                    }
                  : {}),
              }))
          ) {
            precommitResult = {
              outcome: 'rejected',
              reason:
                request.modelSelectionMode === 'auto'
                  ? 'Choose another effort level before using Auto.'
                  : 'Persistent effort requires a Codex chat.',
            };
            return [];
          }
          acceptedRequest = request;
          const runtime = current.runtimeByChatId[tab.id] ?? {
            status: 'idle' as const,
            queuedMessageIds: [],
          };
          startsHeldTurn =
            !asyncAnswer &&
            !['starting', 'streaming', 'awaiting_input', 'completing'].includes(
              runtime.status,
            ) &&
            !this.setupHolds.has(chatRuntimeHostKey(scope, tab.id));
          acceptanceMutations.push({
            type: 'runtime.patched',
            chatId: tab.id,
            runtime: {
              ...runtime,
              queuedMessages: [
                ...(runtime.queuedMessages ?? []),
                {
                  id: `admission:${command.userMessageId}`,
                  request,
                  origin: envelope.origin ?? 'desktop',
                  enqueuedAtMs: timestamp,
                  admitting: true,
                  ...(options.canCommitSend
                    ? { remoteCommandId: envelope.commandId }
                    : {}),
                },
              ],
            },
          });
          return acceptanceMutations;
        },
        {
          ...{
            source: 'renderer-command',
            mutationId: command.agentSenderProvenance
              ? `${this.mutationKeyOf(envelope)}:agent-send-input`
              : this.mutationKeyOf(envelope),
            ...(!command.agentSenderProvenance
              ? {
                  commandResult: {
                    commandId: envelope.commandId,
                    outcome: 'applied' as const,
                    entityId: command.chatId,
                    messageId: command.userMessageId,
                    ...(options.portalSend
                      ? { portalSend: options.portalSend }
                      : {}),
                  },
                }
              : {}),
            ...expectedRevisionOption(envelope),
          },
          chatIds: [command.chatId],
          ...(pendingWindowMessage() === command.userMessageId ||
          options.canCommitSend ||
          options.beforeCommit ||
          terminalTurnState ||
          staleAnswer ||
          verifyPersistent
            ? {
                beforePublish: (): void => {
                  if (options.canCommitSend?.() === false)
                    throw new ChatSendAuthorizationRevokedError();
                  options.beforeCommit?.();
                  verifyPersistent?.();
                  checkWindowSend(command.userMessageId, true);
                  if (staleQuestionAtAdmission) {
                    if (isQuestionForOtherOwner(staleQuestionAtAdmission))
                      throw new Error(OTHER_QUESTION_OWNER_MESSAGE);
                    if (
                      isPendingRequestOpen(
                        staleQuestionAtAdmission.requestId,
                      ) ||
                      isAskUserRequestCancelled(
                        staleQuestionAtAdmission.requestId,
                      )
                    )
                      throw new Error(
                        'The question is no longer eligible for message admission.',
                      );
                  }
                  if (terminalDrives(terminalCheckedTab))
                    throw new ChatSendAuthorizationRevokedError(
                      'Terminal-backed chats cannot be driven from the revisioned renderer.',
                    );
                },
              }
            : {}),
        },
      );

    const commitImplementation = (): Promise<
      { accepted: false } | { accepted: true; result: ChatStateCommit }
    > =>
      implementation &&
      tabBeforeAuthorization?.trackedPlanImplementation?.userMessageId !==
        command.userMessageId
        ? this.withPlanImplementationRevision(
            {
              ...scope,
              chatId: command.chatId,
              planId: implementation.planId,
              revisionNumber: implementation.revisionNumber,
              approvedAt: new Date(timestamp).toISOString(),
            },
            async (source) => {
              implementationSource = source;
              return commitSend();
            },
          )
        : commitSend().then((result) => ({ accepted: true as const, result }));
    const guardedCommit = pendingPlanReviewApproval
      ? await this.withPlanReviewRevision(
          {
            ...scope,
            chatId: command.chatId,
            planId: pendingPlanReviewApproval.planId,
            revisionNumber: pendingPlanReviewApproval.revisionNumber,
            approvedAt: new Date(timestamp).toISOString(),
          },
          async () => {
            implementationSource = 'opencode';
            return commitSend();
          },
        )
      : await commitImplementation();
    if (!guardedCommit.accepted) {
      return commandResult(
        envelope,
        await this.repository.getRevision(scope),
        'rejected',
        {
          reason:
            'The saved plan changed. Request a new proposal before implementing it.',
        },
      );
    }
    const commit = guardedCommit.result;

    if (precommitResult) {
      return commandResult(envelope, commit.revision, precommitResult.outcome, {
        messageId: command.userMessageId,
        ...(precommitResult.reason ? { reason: precommitResult.reason } : {}),
      });
    }

    const canonical = commit.state.tabsFile.tabs.find(
      (candidate) => candidate.id === command.chatId,
    );
    if (!canonical) {
      throw new Error(
        `Committed chat ${command.chatId} is missing from canonical state`,
      );
    }
    if (!commit.applied && !command.agentSenderProvenance) {
      return commandResult(envelope, commit.revision, 'already_applied', {
        entityId: command.chatId,
        messageId: command.userMessageId,
      });
    }
    const request =
      acceptedRequest ??
      (command.agentSenderProvenance
        ? {
            ...admittedSendRequest(scope, command, canonical, {
              asyncAnswer,
              legacyCodexEffort: options.legacyCodexEffort,
            }),
            ...(admittedApproval ? { admittedApproval } : {}),
          }
        : undefined);
    if (!request)
      throw new Error(
        `Accepted chat request ${command.userMessageId} is missing`,
      );
    const setupHold = asyncAnswer
      ? undefined
      : (this.setupHolds.get(chatRuntimeHostKey(scope, command.chatId)) ??
        this.beginSetupHold(scope, command.chatId));
    if (setupHold) {
      await setupHold.acquired;
      const installing =
        startsHeldTurn && setupHold.owner === undefined
          ? this.commitAdmittedPrompt(
              scope,
              envelope,
              command,
              timestamp,
              undefined,
              { cancelledBeforeDispatch: false, startsTurn: true },
              options.canCommitSend,
              options.beforeCommit,
            ).then((installed) => {
              if (installed)
                this.holdTurnForSetup(setupHold, {
                  key: awaitingSetupKey(scope, command),
                  scope,
                  command,
                  timestamp,
                  dispatch: {
                    envelope,
                    command,
                    revision: commit.revision,
                    admissionCheck,
                    ...(verifyAgentSelection
                      ? {
                          agentSelection: {
                            request,
                            verify: verifyAgentSelection,
                          },
                        }
                      : {}),
                    ...(hasPersistentEffort(request)
                      ? { persistentModel: request.model }
                      : {}),
                    ...(request.legacyCodexEffort
                      ? { legacyCodexEffort: true as const }
                      : {}),
                    ...(options.canCommitSend
                      ? { canCommit: options.canCommitSend }
                      : {}),
                    ...(options.beforeCommit
                      ? { beforeCommit: options.beforeCommit }
                      : {}),
                  },
                });
              return installed;
            })
          : undefined;
      if (installing) setupHold.installing = installing;
      let installed = false;
      try {
        installed = installing !== undefined && (await installing);
      } catch (error) {
        if (
          !staleAnswer &&
          !(error instanceof ChatSendAuthorizationRevokedError) &&
          !(error instanceof ChatSendCommitRefusedError) &&
          !(error instanceof PersistentSettingsRefusal)
        )
          throw error;
        const reason = error instanceof Error ? error.message : String(error);
        const rollback = await this.rollbackAdmission(
          scope,
          envelope,
          command,
          { previousPlanTracking, previousPlanReview },
          reason,
          undefined,
          staleAnswer && { answer: staleAnswer, timestamp },
        );
        if (rollback.retained)
          return commandResult(envelope, rollback.revision, 'applied', {
            entityId: command.chatId,
            messageId: command.userMessageId,
          });
        if (error instanceof ChatSendCommitRefusedError) throw error;
        return commandResult(envelope, rollback.revision, 'rejected', {
          reason,
        });
      }
      if (installed) {
        await setupHold.acquired;
        return commandResult(envelope, commit.revision, 'applied', {
          entityId: command.chatId,
          messageId: command.userMessageId,
        });
      }
    }
    return this.dispatchAdmitted(
      scope,
      envelope,
      command,
      commit.revision,
      {
        request,
        timestamp,
        installedStartingRuntime: false,
        previousPlanTracking,
        previousPlanReview,
      },
      questionSettlement,
      options.canCommitSend,
      options.beforeCommit,
    );
  }

  private beginSetupHold(
    scope: ChatScopeKey,
    chatId: string,
  ): SetupHold | undefined {
    const setup = this.awaitWorktreeSetup(scope);
    if (!setup) return undefined;
    const key = chatRuntimeHostKey(scope, chatId);
    const target = { ...scope, chatId };
    const releaseDispatch = this.holdDispatch(key);
    const hold: SetupHold = {
      scope,
      chatId,
      acquired: this.worktreeSetupQueue.hold(target).catch((error: unknown) => {
        logMainProcessWarn(
          `[chat-state] Could not hold the chat queue for worktree setup for ${scope.projectId}/${scope.worktreeId}/${chatId}:`,
          error,
        );
      }),
      owner: undefined,
    };
    this.setupHolds.set(key, hold);
    void setup
      .catch((): WorktreeGitSetupOutcome => 'failed')
      .then((outcome) => this.settleSetupHold(hold, outcome))
      .catch((error: unknown) => {
        logMainProcessWarn(
          `[chat-state] A send held for worktree setup did not settle for ${scope.projectId}/${scope.worktreeId}/${chatId}:`,
          error,
        );
      })
      .finally(() => {
        hold.owner?.preparation?.finish();
        if (hold.owner) this.heldSends.delete(hold.owner.key);
        if (this.setupHolds.get(key) === hold) this.setupHolds.delete(key);
        releaseDispatch();
      });
    return hold;
  }

  private holdTurnForSetup(
    hold: SetupHold,
    admitted: Omit<HeldSend, 'preparation' | 'state'>,
  ): void {
    const { scope, command } = admitted;
    const held: HeldSend = {
      ...admitted,
      preparation: beginChatTurnPreparation({
        ...scope,
        chatId: command.chatId,
        userMessageId: command.userMessageId,
        onCancel: () => this.settleHeldSend(held, 'cancelled'),
      }),
      state: 'held',
    };
    hold.owner = held;
    this.heldSends.set(held.key, held);
    const target = { ...scope, chatId: command.chatId };
    hold.acquired = hold.acquired
      .then(() => this.worktreeSetupQueue.hold(target, command.userMessageId))
      .catch((error: unknown) => {
        logMainProcessWarn(
          `[chat-state] Could not hold the chat queue for worktree setup for ${scope.projectId}/${scope.worktreeId}/${command.chatId}:`,
          error,
        );
      });
  }

  private async settleSetupHold(
    hold: SetupHold,
    outcome: WorktreeGitSetupOutcome,
  ): Promise<void> {
    hold.outcome = outcome;
    await hold.acquired;
    await hold.installing?.catch(() => false);
    await hold.acquired;
    if (this.draining) return;
    const target = { ...hold.scope, chatId: hold.chatId };
    const key = chatRuntimeHostKey(hold.scope, hold.chatId);
    const owner = hold.owner;
    if (outcome !== 'ready') {
      if (owner) await this.settleHeldSend(owner, outcome);
      await this.untilSettled(hold, async () => {
        await this.worktreeSetupQueue.takeHeld(target, outcome);
        await this.worktreeSetupQueue.release(target);
      });
      if (this.setupHolds.get(key) === hold) this.setupHolds.delete(key);
      return;
    }
    try {
      if (owner) await this.dispatchHeldTurn(hold, owner);
    } finally {
      await this.untilSettled(hold, () =>
        this.worktreeSetupQueue.release(target),
      );
      if (!this.draining && this.setupHolds.get(key) === hold)
        this.setupHolds.delete(key);
    }
  }

  private async untilSettled(
    hold: SetupHold,
    step: () => Promise<void>,
  ): Promise<void> {
    for (let attempt = 0; !this.draining; attempt += 1) {
      try {
        await step();
        return;
      } catch (error) {
        logMainProcessWarn(
          `[chat-state] Could not end the worktree setup hold of ${hold.scope.projectId}/${hold.scope.worktreeId}/${hold.chatId}; retrying:`,
          error,
        );
      }
      await new Promise<void>((resolve) => {
        this.schedule(
          resolve,
          Math.min(1_000 * 2 ** attempt, 30_000),
        ).unref?.();
      });
    }
  }

  private async dispatchHeldTurn(
    hold: SetupHold,
    held: HeldSend,
  ): Promise<void> {
    if (held.state !== 'held') return;
    const { scope, command } = held;
    await this.worktreeSetupQueue.release(
      { ...scope, chatId: command.chatId },
      { firstUserMessageId: command.userMessageId },
    );
    const committed = await this.repository.hasMessage(
      scope,
      command.chatId,
      command.userMessageId,
    );
    const { dispatch } = held;
    const promptRequest = dispatch.command;
    const { agentSelection } = dispatch;
    if (
      agentSelection ||
      promptRequest.turnOverride?.modelConfig?.thinkingLevel === 'persistent'
    ) {
      try {
        if (agentSelection)
          await preparePersistentSettings(
            scope,
            command.chatId,
            agentSelection.request,
          );
        else await refreshPersistentPromptEvidence();
      } catch {
        if (held.state !== 'held' || this.draining) return;
        await this.settleHeldSend(
          held,
          'failed',
          new PersistentSettingsRefusal().message,
        );
        return;
      }
    }
    const admissionDefault = dispatch.admissionCheck
      ? await readAdmissionDefault(scope)
      : undefined;
    const state = await this.repository.getState(scope, {
      chatIds: [command.chatId],
    });
    if (held.state !== 'held' || this.draining) return;
    const tab = state.tabsFile.tabs.find(
      (candidate) => candidate.id === command.chatId,
    );
    const runtime = state.runtimeByChatId[command.chatId];
    const ownsRuntime =
      runtime?.activeTurn?.userMessageId === command.userMessageId;
    if (
      held.preparation?.cancelled === true ||
      !tab ||
      tab.kind === 'file' ||
      tab.readOnly === true ||
      !committed ||
      (ownsRuntime && !UNFINISHED_RUNTIME_STATUSES.includes(runtime.status))
    ) {
      await this.settleHeldSend(held, 'cancelled');
      return;
    }
    try {
      persistentPromptProof(promptRequest)?.(tab);
      agentSelection?.verify(tab);
    } catch (error) {
      if (!(error instanceof PersistentSettingsRefusal)) throw error;
      await this.settleHeldSend(held, 'failed', error.message);
      return;
    }
    const key = chatRuntimeHostKey(hold.scope, hold.chatId);
    const admissionRefusal = dispatch.admissionCheck?.(tab);
    if (admissionRefusal !== undefined) {
      await this.settleHeldSend(held, 'failed', admissionRefusal);
      return;
    }
    const admittedCommand = dispatch.command;
    if (dispatch.legacyCodexEffort && hasPersistentEffort(tab)) {
      await this.settleHeldSend(
        held,
        'failed',
        LEGACY_PERSISTENT_EFFORT_REFUSAL,
      );
      return;
    }
    if (dispatch.beforeCommit) {
      try {
        dispatch.beforeCommit();
      } catch (error) {
        await this.settleHeldSend(
          held,
          'failed',
          error instanceof Error ? error.message : String(error),
        );
        return;
      }
    }
    const override = admittedCommand.turnOverride;
    let routedTab = tab;
    if (override?.model !== undefined || override?.providerType !== undefined) {
      try {
        routedTab = await this.commitTurnOverrideModel(
          scope,
          admittedCommand,
          tab,
          dispatch.canCommit,
          dispatch.beforeCommit,
        );
      } catch (error) {
        if (error instanceof ChatSendCommitRefusedError) {
          await this.settleHeldSend(held, 'failed', error.message);
          return;
        }
        throw error;
      }
    }
    if (held.state !== 'held' || this.draining) return;
    const request = {
      ...admittedSendRequest(scope, admittedCommand, routedTab, {
        legacyCodexEffort: dispatch.legacyCodexEffort,
      }),
      ...(dispatch.admissionCheck
        ? { admittedApproval: admittedApprovalOf(tab, admissionDefault) }
        : {}),
      ...(admittedCommand.trackedPlanImplementation
        ? { queuedPlanImplementation: true as const }
        : {}),
    };
    if (dispatch.canCommit?.() === false) {
      await this.settleHeldSend(held, 'cancelled');
      return;
    }
    if (dispatch.beforeCommit) {
      try {
        dispatch.beforeCommit();
      } catch (error) {
        await this.settleHeldSend(
          held,
          'failed',
          error instanceof Error ? error.message : String(error),
        );
        return;
      }
    }
    if (
      request.legacyCodexEffort &&
      (hasPersistentEffort(request) ||
        hasPersistentEffort(request.turnOverride))
    ) {
      await this.settleHeldSend(
        held,
        'failed',
        LEGACY_PERSISTENT_EFFORT_REFUSAL,
      );
      return;
    }
    if (
      hasPersistentEffort(request) !==
        (dispatch.persistentModel !== undefined) ||
      (dispatch.persistentModel !== undefined &&
        (request.model !== dispatch.persistentModel ||
          request.modelSelectionMode === 'auto' ||
          !isCodexPersistentSendRoute(request)))
    ) {
      await this.settleHeldSend(
        held,
        'failed',
        'The model or effort changed during setup. Send the message again.',
      );
      return;
    }
    held.state = 'dispatching';
    if (this.setupHolds.get(key) === hold) this.setupHolds.delete(key);
    await this.dispatchAdmitted(
      scope,
      dispatch.envelope,
      admittedCommand,
      dispatch.revision,
      {
        request,
        timestamp: held.timestamp,
        installedStartingRuntime: ownsRuntime,
        acknowledged: true,
      },
      undefined,
      dispatch.canCommit,
      dispatch.beforeCommit,
    );
  }

  private async commitTurnOverrideModel(
    scope: ChatScopeKey,
    command: Pick<
      SendMessageCommand,
      'chatId' | 'userMessageId' | 'model' | 'providerType'
    >,
    tab: PersistedChatTab,
    canCommit?: ChatPairingCheck,
    beforeCommit?: ChatSendBeforeCommitCheck,
  ): Promise<PersistedChatTab> {
    assertChatPairingAuthorized(canCommit);
    beforeCommit?.();
    if (tabWithSendModel(tab, command) === tab) return tab;
    const commit = await this.repository.transactWith(
      scope,
      (current) => {
        const latest = current.tabsFile.tabs.find(
          (candidate) => candidate.id === command.chatId,
        );
        if (!latest || latest.kind === 'file') return [];
        const next = tabWithSendModel(latest, command);
        return next === latest ? [] : [{ type: 'tab.created', tab: next }];
      },
      {
        source: 'automation',
        mutationId: `${command.chatId}:${command.userMessageId}:override-model`,
        chatIds: [command.chatId],
        ...(canCommit || beforeCommit
          ? {
              beforePublish: (): void => {
                assertChatPairingAuthorized(canCommit);
                beforeCommit?.();
              },
            }
          : {}),
      },
    );
    const committed = commit.state.tabsFile.tabs.find(
      (candidate) => candidate.id === command.chatId,
    );
    return committed && committed.kind !== 'file' ? committed : tab;
  }

  private async settleHeldSend(
    held: HeldSend,
    outcome: 'cancelled' | 'failed',
    reason: string = WORKTREE_SETUP_FAILED,
  ): Promise<void> {
    if (held.state !== 'held') return;
    held.state = 'settled';
    await this.endUnacceptedTurn(
      held.scope,
      held.command,
      held.timestamp,
      outcome,
      reason,
    );
  }

  public endUnsentTurn(
    request: ChatScopeKey & { chatId: string; userMessageId: string },
    startedAt: number,
    reason: string,
  ): Promise<void> {
    return this.endUnacceptedTurn(
      { projectId: request.projectId, worktreeId: request.worktreeId },
      request,
      startedAt,
      'failed',
      reason,
      0,
      true,
    );
  }

  private async endUnacceptedTurn(
    scope: ChatScopeKey,
    command: { chatId: string; userMessageId: string },
    startedAt: number,
    outcome: 'cancelled' | 'failed',
    reason: string,
    attempt = 0,
    keepsReason = false,
  ): Promise<void> {
    const occurredAt = this.now();
    const endKey = awaitingSetupKey(scope, command);
    this.unrecordedTurnEnds.add(endKey);
    let acceptedMeanwhile = false;
    try {
      if (
        attempt > 0 &&
        (await this.repository.hasMutation(
          scope,
          `${command.chatId}:${command.userMessageId}:accepted`,
        ))
      ) {
        this.unrecordedTurnEnds.delete(endKey);
        return;
      }
      await this.repository.transactWith(
        scope,
        (current) => {
          const tab = current.tabsFile.tabs.find(
            (candidate) => candidate.id === command.chatId,
          );
          if (!tab) return [];
          if (
            attempt > 0 &&
            tab.lastAcceptedUserMessageId === command.userMessageId
          ) {
            acceptedMeanwhile = true;
            return [];
          }
          const runtime = current.runtimeByChatId[command.chatId];
          const ended = recordUnacceptedTurnEnds(
            tab,
            runtime,
            [
              {
                userMessageId: command.userMessageId,
                startedAt,
                outcome,
                reason,
              },
            ],
            occurredAt,
          );
          const lastRowId = ended.mutations
            .flatMap((mutation) =>
              mutation.type === 'message.upserted' ? [mutation.message.id] : [],
            )
            .pop();
          return [
            ...ended.mutations,
            ...(keepsReason &&
            tab.messages.some(({ id }) => id === command.userMessageId)
              ? [
                  unsentPromptErrorRow(
                    tab.id,
                    command.userMessageId,
                    reason,
                    occurredAt,
                    lastRowId,
                  ),
                ]
              : []),
            ...(ended.runtime !== undefined && ended.runtime !== runtime
              ? [
                  {
                    type: 'runtime.patched' as const,
                    chatId: command.chatId,
                    runtime: ended.runtime,
                  },
                ]
              : []),
          ];
        },
        {
          source: 'provider',
          mutationId: keepsReason
            ? `${unacceptedTurnMutationId(command, outcome)}:${startedAt}`
            : unacceptedTurnMutationId(command, outcome),
          checkpoint: true,
          chatIds: [command.chatId],
        },
      );
    } catch (error) {
      logMainProcessWarn(
        `[chat-state] Could not record how an unaccepted turn ended for ${scope.projectId}/${scope.worktreeId}/${command.chatId}:`,
        error,
      );
      if (!this.draining && attempt < UNACCEPTED_TURN_END_RETRIES) {
        const retry = this.schedule(
          () => {
            void this.endUnacceptedTurn(
              scope,
              command,
              startedAt,
              outcome,
              reason,
              attempt + 1,
              keepsReason,
            );
          },
          Math.min(1_000 * 2 ** attempt, 30_000),
        );
        retry.unref?.();
      }
      return;
    }
    this.unrecordedTurnEnds.delete(endKey);
    if (acceptedMeanwhile) return;
    this.deliverUnacceptedTurnEnd(scope, command, outcome, reason);
  }

  private deliverUnacceptedTurnEnd(
    scope: ChatScopeKey,
    command: { chatId: string; userMessageId: string },
    outcome: 'cancelled' | 'failed',
    reason: string,
    marker: Record<string, true> = { canopy_turn_unaccepted: true },
  ): void {
    void this.notifyTurnTerminal({
      ...scope,
      chatId: command.chatId,
      userMessageId: command.userMessageId,
      outcome,
      data: {
        type: 'result',
        is_error: outcome === 'failed',
        result: outcome === 'failed' ? reason : 'Cancelled',
        canopy_turn_user_message_id: command.userMessageId,
        ...marker,
      },
    }).catch((error: unknown) => {
      logMainProcessWarn(
        `[chat-state] Could not deliver the end of an unaccepted turn for ${scope.projectId}/${scope.worktreeId}/${command.chatId}:`,
        error,
      );
    });
  }

  private async settleHeldSendsOfChat(
    scope: ChatScopeKey,
    chatId: string,
  ): Promise<void> {
    const runtimeHostKey = chatRuntimeHostKey(scope, chatId);
    await Promise.all(
      Array.from(this.heldSends.values())
        .filter(
          (held) =>
            chatRuntimeHostKey(held.scope, held.command.chatId) ===
            runtimeHostKey,
        )
        .map((held) => this.settleHeldSend(held, 'cancelled')),
    );
  }

  private async commitAdmittedPrompt(
    scope: ChatScopeKey,
    envelope: ChatCommandEnvelope,
    command: SendMessageCommand,
    timestamp: number,
    asyncAnswer: AsyncQuestionSend | undefined,
    options: { cancelledBeforeDispatch: boolean; startsTurn: boolean },
    canCommit?: ChatPairingCheck,
    beforeCommit?: ChatSendBeforeCommitCheck,
  ): Promise<boolean> {
    assertChatPairingAuthorized(canCommit);
    beforeCommit?.();
    const verifyPrompt = persistentPromptProof(command);
    let installed = false;
    await this.repository.transactWith(
      scope,
      (current, _revision, transaction) => {
        const tab = current.tabsFile.tabs.find(
          (candidate) => candidate.id === command.chatId,
        );
        if (
          !tab ||
          tab.kind === 'file' ||
          tab.readOnly ||
          transaction.hasRemovedMessage(command.userMessageId)
        ) {
          throw new Error('Target chat no longer accepts this message');
        }
        verifyPrompt?.(tab);
        const runtime = current.runtimeByChatId[tab.id];
        const runtimeAfterAdmission = removeAdmittingRuntimeEntry(
          runtime,
          command.userMessageId,
        );
        const hasAdmittingEntry = runtimeAfterAdmission !== runtime;
        if (tab.messages.some(({ id }) => id === command.userMessageId)) {
          return runtimeAfterAdmission && hasAdmittingEntry
            ? [
                {
                  type: 'runtime.patched',
                  chatId: tab.id,
                  runtime: runtimeAfterAdmission,
                },
              ]
            : [];
        }
        const turnAlreadyActive =
          runtime !== undefined &&
          ['starting', 'streaming', 'awaiting_input', 'completing'].includes(
            runtime.status,
          );
        installed =
          options.startsTurn &&
          !options.cancelledBeforeDispatch &&
          !asyncAnswer &&
          !turnAlreadyActive;
        const automationBanner =
          command.automationDispatch || command.systemInitiation
            ? buildAutomationInfoMessage(
                initiationRequestFields(command),
                command.userMessageId,
                tab.messages,
                timestamp,
              )
            : null;
        const mutations: ChatCoreMutation[] = [
          ...(automationBanner &&
          !tab.messages.some(({ id }) => id === automationBanner.id)
            ? [
                {
                  type: 'message.upserted' as const,
                  chatId: tab.id,
                  message: automationBanner,
                },
              ]
            : []),
          {
            type: 'message.upserted',
            chatId: tab.id,
            message: {
              ...buildUserMessage(command, timestamp),
              ...(asyncAnswer
                ? {
                    blocks: [
                      {
                        type: 'text',
                        text: command.text,
                        asyncQuestionAnswer: {
                          requestId: asyncAnswer.questionId,
                          startsTurn: options.startsTurn,
                          answers: asyncAnswer.answers,
                        },
                      },
                    ],
                  }
                : {}),
            },
          },
        ];
        if (installed) {
          if (!command.planReviewApproval)
            mutations.push(...retireSupersededPlanExitMutations(tab));
          const nextRuntime: ChatRuntimeState = {
            ...runtimeAfterAdmission,
            status: 'starting',
            queuedMessageIds: runtime?.queuedMessageIds ?? [],
            activeTurn: {
              userMessageId: command.userMessageId,
              startedAt: timestamp,
            },
            lastActivityAt: timestamp,
          };
          mutations.push({
            type: 'runtime.patched',
            chatId: tab.id,
            runtime: nextRuntime,
          });
        } else if (runtimeAfterAdmission && hasAdmittingEntry) {
          mutations.push({
            type: 'runtime.patched',
            chatId: tab.id,
            runtime: runtimeAfterAdmission,
          });
        }
        return mutations;
      },
      {
        source: 'renderer-command',
        mutationId: `${this.mutationKeyOf(envelope)}:immediate-prompt`,
        chatIds: [command.chatId],
        ...(canCommit || beforeCommit || verifyPrompt
          ? {
              beforePublish: (): void => {
                assertChatPairingAuthorized(canCommit);
                beforeCommit?.();
                verifyPrompt?.();
              },
            }
          : {}),
      },
    );
    return installed;
  }

  private async rollbackAdmission(
    scope: ChatScopeKey,
    envelope: ChatCommandEnvelope,
    command: SendMessageCommand,
    admitted: {
      previousPlanTracking?: ChatTabMetadataPatch;
      previousPlanReview?: ChatTabMetadataPatch;
    },
    reason: string,
    retryAttempt: number | undefined,
    stale?: { answer: StaleQuestionSend; timestamp: number },
  ): Promise<{ revision: number; retained: boolean }> {
    let retained = false;
    const commit = await this.repository.transactWith(
      scope,
      (current): ChatCoreMutation[] => {
        const tab = current.tabsFile.tabs.find(
          (candidate) => candidate.id === command.chatId,
        );
        if (!tab) return [];
        if (
          stale &&
          hasDurableQuestionSendOwnership(
            current,
            tab.id,
            command.userMessageId,
          )
        ) {
          retained = true;
          return [];
        }
        const mutations: ChatCoreMutation[] = tab.messages.some(
          (message) => message.id === command.userMessageId,
        )
          ? [
              {
                type: 'message.removed',
                chatId: command.chatId,
                messageId: command.userMessageId,
              },
            ]
          : [{ type: 'tab.metadata_patched', tabId: tab.id, patch: {} }];
        const ownsPlanReview =
          admitted.previousPlanReview !== undefined &&
          tab.planReviewAdmissionId === command.userMessageId;
        if (
          admitted.previousPlanTracking &&
          tab.trackedPlanImplementation?.userMessageId === command.userMessageId
        ) {
          const { trackedPlanReviewStatus, ...linkOnly } =
            admitted.previousPlanTracking;
          mutations.push({
            type: 'tab.metadata_patched',
            tabId: tab.id,
            patch:
              admitted.previousPlanReview && !ownsPlanReview
                ? linkOnly
                : { ...linkOnly, trackedPlanReviewStatus },
          });
        }
        if (admitted.previousPlanReview && ownsPlanReview)
          mutations.push({
            type: 'tab.metadata_patched',
            tabId: tab.id,
            patch: admitted.previousPlanReview,
          });
        const runtime = current.runtimeByChatId[tab.id];
        const runtimeAfterAdmission = removeAdmittingRuntimeEntry(
          runtime,
          command.userMessageId,
        );
        if (stale && runtimeAfterAdmission !== runtime) {
          const question = current.tabsFile.pendingQuestions?.find(
            (candidate) =>
              candidate.chatId === tab.id &&
              candidate.requestId === stale.answer.question.requestId,
          );
          if (
            question &&
            question.answeredAt === stale.timestamp &&
            isSamePersistedValue(question.answers, stale.answer.answers)
          ) {
            const { answeredAt, answers, ...unanswered } = question;
            void answeredAt;
            void answers;
            mutations.push({
              type: 'pending_question.upserted',
              question: unanswered,
            });
          }
        }
        if (runtimeAfterAdmission && runtimeAfterAdmission !== runtime) {
          mutations.push({
            type: 'runtime.patched',
            chatId: tab.id,
            runtime: runtimeAfterAdmission,
          });
        }
        return mutations;
      },
      {
        source: 'renderer-command',
        mutationId: `${this.mutationKeyOf(envelope)}:queue-rejected`,
        commandResult: {
          commandId: envelope.commandId,
          outcome: 'rejected',
          reason,
          ...(retryAttempt !== undefined ? { retryAttempt } : {}),
        },
        chatIds: [command.chatId],
      },
    );
    return { revision: commit.revision, retained };
  }

  private async dispatchAdmitted(
    scope: ChatScopeKey,
    envelope: ChatCommandEnvelope,
    command: SendMessageCommand,
    revision: number,
    admitted: {
      request: ChatSendMessageRequest;
      timestamp: number;
      installedStartingRuntime: boolean;
      acknowledged?: boolean;
      previousPlanTracking?: ChatTabMetadataPatch;
      previousPlanReview?: ChatTabMetadataPatch;
    },
    questionSettlement?: QuestionSendSettlement,
    canCommit?: ChatPairingCheck,
    beforeCommit?: ChatSendBeforeCommitCheck,
  ): Promise<ChatCommandResult> {
    const asyncAnswer =
      questionSettlement?.kind === 'async' ? questionSettlement : undefined;
    const staleAnswer =
      questionSettlement?.kind === 'stale' ? questionSettlement : undefined;
    const { request, timestamp } = admitted;
    let { installedStartingRuntime } = admitted;
    const commitImmediatePrompt = async (options: {
      cancelledBeforeDispatch: boolean;
      startsTurn: boolean;
    }): Promise<void> => {
      if (
        await this.commitAdmittedPrompt(
          scope,
          envelope,
          command,
          timestamp,
          asyncAnswer,
          options,
          canCommit,
          beforeCommit,
        )
      )
        installedStartingRuntime = true;
    };
    let dispatchFailure: string | undefined;
    try {
      persistentPromptProof(request)?.(request);
      await this.dispatch(
        request,
        envelope.origin ?? 'desktop',
        commitImmediatePrompt,
        canCommit,
        beforeCommit,
      );
      if (asyncAnswer) {
        await this.retireQuestionSendAdmission(
          scope,
          command.chatId,
          command.userMessageId,
          `${this.mutationKeyOf(envelope)}:answer-admission-retired`,
        );
      }
    } catch (error) {
      if (isAgentSenderContextError(error)) {
        if (!asyncAnswer && command.agentSenderProvenance) {
          await this.repository.transactWith(
            scope,
            (current) => {
              const tab = current.tabsFile.tabs.find(
                (candidate) => candidate.id === command.chatId,
              );
              return [
                ...(tab?.messages.some(
                  (message) => message.id === command.userMessageId,
                )
                  ? [
                      {
                        type: 'message.removed' as const,
                        chatId: command.chatId,
                        messageId: command.userMessageId,
                      },
                    ]
                  : []),
                ...((): ChatCoreMutation[] => {
                  const runtime = current.runtimeByChatId[command.chatId];
                  if (
                    !installedStartingRuntime ||
                    runtime?.activeTurn?.userMessageId !== command.userMessageId
                  )
                    return [];
                  const {
                    activeTurn: _ownedTurn,
                    error: _error,
                    ...rest
                  } = runtime;
                  void _ownedTurn;
                  void _error;
                  return [
                    {
                      type: 'runtime.patched' as const,
                      chatId: command.chatId,
                      runtime: {
                        ...rest,
                        status: 'idle' as const,
                        lastActivityAt: this.now(),
                      },
                    },
                  ];
                })(),
              ];
            },
            {
              source: 'renderer-command',
              mutationId: `${this.mutationKeyOf(envelope)}:agent-send-rejected`,
              commandResult: {
                commandId: envelope.commandId,
                outcome: 'rejected',
                reason: error.message,
              },
              chatIds: [command.chatId],
            },
          );
        }
        throw error;
      }
      const reason = error instanceof Error ? error.message : String(error);
      if (asyncAnswer) {
        if (
          await this.hasDurableAnswerOwnership(
            scope,
            command.chatId,
            command.userMessageId,
          )
        ) {
          let rejectedRevision = revision;
          try {
            const retained = await this.repository.transactWith(
              scope,
              (current): ChatCoreMutation[] => {
                const tab = current.tabsFile.tabs.find(
                  (candidate) => candidate.id === command.chatId,
                );
                if (!tab) return [];
                const mutations: ChatCoreMutation[] = [];
                const runtime = current.runtimeByChatId[tab.id];
                const nextRuntime = removeAdmittingRuntimeEntry(
                  runtime,
                  command.userMessageId,
                );
                if (nextRuntime && nextRuntime !== runtime) {
                  mutations.push({
                    type: 'runtime.patched',
                    chatId: tab.id,
                    runtime: nextRuntime,
                  });
                }
                return mutations;
              },
              {
                source: 'renderer-command',
                mutationId: `${this.mutationKeyOf(envelope)}:answer-delivery-failed`,
                chatIds: [command.chatId],
              },
            );
            rejectedRevision = retained.revision;
          } catch {}
          return commandResult(envelope, rejectedRevision, 'rejected', {
            reason,
          });
        }
        const rollback = await this.repository.transactWith(
          scope,
          (current) => {
            const question = current.tabsFile.pendingQuestions?.find(
              (candidate) =>
                candidate.requestId === asyncAnswer.questionId &&
                candidate.chatId === command.chatId,
            );
            const mutations: ChatCoreMutation[] = [];
            if (question?.answeredAt === timestamp) {
              const {
                answeredAt: _answeredAt,
                answers: _answers,
                ...pending
              } = question;
              void _answeredAt;
              void _answers;
              mutations.push(
                { type: 'pending_question.upserted', question: pending },
                {
                  type: 'message.removed',
                  chatId: command.chatId,
                  messageId: command.userMessageId,
                },
              );
            }
            const runtime = current.runtimeByChatId[command.chatId];
            const runtimeAfterAdmission = removeAdmittingRuntimeEntry(
              runtime,
              command.userMessageId,
            );
            if (runtimeAfterAdmission && runtimeAfterAdmission !== runtime) {
              mutations.push({
                type: 'runtime.patched',
                chatId: command.chatId,
                runtime: runtimeAfterAdmission,
              });
            }
            return mutations;
          },
          {
            source: 'renderer-command',
            mutationId: `${this.mutationKeyOf(envelope)}:answer-rejected`,
            commandResult: {
              commandId: envelope.commandId,
              outcome: 'rejected',
              reason,
            },
          },
        );
        return commandResult(envelope, rollback.revision, 'rejected', {
          reason,
        });
      }
      if (!installedStartingRuntime && admitted.acknowledged !== true) {
        const retryAttempt =
          error instanceof ChatSendAuthorizationRevokedError ||
          error instanceof ChatSendCommitRefusedError
            ? undefined
            : (this.commandAttempts.get(envelope) ?? 0) + 1;
        const rollback = await this.rollbackAdmission(
          scope,
          envelope,
          command,
          admitted,
          reason,
          retryAttempt,
          staleAnswer && { answer: staleAnswer, timestamp },
        );
        if (rollback.retained) {
          await this.retireQuestionSendAdmission(
            scope,
            command.chatId,
            command.userMessageId,
            `${this.mutationKeyOf(envelope)}:answer-admission-retained`,
          ).catch(() => undefined);
          return commandResult(envelope, rollback.revision, 'applied', {
            entityId: command.chatId,
            messageId: command.userMessageId,
          });
        }
        if (error instanceof ChatSendCommitRefusedError) throw error;
        return commandResult(envelope, rollback.revision, 'rejected', {
          reason,
        });
      }
      if (
        await this.repository.hasMutation(
          scope,
          `${command.chatId}:${command.userMessageId}:accepted`,
        )
      ) {
        await this.transactWithTurnHandoff(
          scope,
          (current): ChatCoreMutation[] => {
            const runtime = current.runtimeByChatId[command.chatId];
            if (
              runtime !== undefined &&
              runtime.activeTurn?.userMessageId !== command.userMessageId &&
              UNFINISHED_RUNTIME_STATUSES.includes(runtime.status)
            )
              return error instanceof ChatSendCommitRefusedError &&
                current.tabsFile.tabs.some((tab) => tab.id === command.chatId)
                ? [
                    {
                      type: 'tab.metadata_patched',
                      tabId: command.chatId,
                      patch: {},
                    },
                  ]
                : [];
            const failedRuntime: ChatRuntimeState = {
              status: 'failed',
              queuedMessageIds: runtime?.queuedMessageIds ?? [],
              ...(runtime?.queuedMessages
                ? { queuedMessages: runtime.queuedMessages }
                : {}),
              ...(runtime?.turn !== undefined ? { turn: runtime.turn } : {}),
              activeTurn: {
                userMessageId: command.userMessageId,
                startedAt: timestamp,
              },
              lastActivityAt: this.now(),
              error: {
                code: 'provider_error',
                message: reason,
                retryable: true,
                occurredAt: new Date(this.now()).toISOString(),
              },
            };
            const tab = current.tabsFile.tabs.find(
              (candidate) => candidate.id === command.chatId,
            );
            const turnEnds = tab
              ? settleTurnEnds(
                  tab.turnEnds,
                  runtime,
                  failedRuntime,
                  command.userMessageId,
                  this.now(),
                )
              : undefined;
            return [
              ...(tab && turnEnds && turnEnds !== tab.turnEnds
                ? [
                    {
                      type: 'tab.metadata_patched' as const,
                      tabId: tab.id,
                      patch: { turnEnds },
                    },
                  ]
                : []),
              {
                type: 'runtime.patched',
                chatId: command.chatId,
                runtime: failedRuntime,
              },
              ...settleRefusedAgentInput(tab, command.userMessageId, reason),
            ];
          },
          {
            source: 'provider',
            mutationId: `${this.mutationKeyOf(envelope)}:dispatch-failed`,
            checkpoint: true,
            ...(error instanceof ChatSendCommitRefusedError
              ? {
                  commandResult: {
                    commandId: envelope.commandId,
                    outcome: 'rejected' as const,
                    reason,
                  },
                }
              : {}),
            chatIds: [command.chatId],
          },
        );
        dispatchFailure = reason;
      } else {
        await this.endUnacceptedTurn(
          scope,
          command,
          timestamp,
          'failed',
          reason,
        );
        dispatchFailure = reason;
        if (
          command.agentSenderProvenance ||
          error instanceof ChatSendCommitRefusedError
        )
          await this.repository.transactWith(
            scope,
            (current): ChatCoreMutation[] => {
              const tab = current.tabsFile.tabs.find(
                (candidate) => candidate.id === command.chatId,
              );
              const mutations = settleRefusedAgentInput(
                tab,
                command.userMessageId,
                reason,
              );
              if (
                mutations.length === 0 &&
                error instanceof ChatSendCommitRefusedError &&
                tab
              )
                return [
                  {
                    type: 'tab.metadata_patched',
                    tabId: tab.id,
                    patch: {},
                  },
                ];
              return mutations;
            },
            {
              source: 'provider',
              mutationId: `${envelope.commandId}:agent-input-refused`,
              ...(error instanceof ChatSendCommitRefusedError
                ? {
                    commandResult: {
                      commandId: envelope.commandId,
                      outcome: 'rejected' as const,
                      reason,
                    },
                  }
                : {}),
              chatIds: [command.chatId],
            },
          );
      }
      if (error instanceof ChatSendCommitRefusedError) throw error;
    }
    return commandResult(envelope, revision, 'applied', {
      entityId: command.chatId,
      messageId: command.userMessageId,
      ...(dispatchFailure === undefined
        ? {}
        : { turnDispatch: 'failed' as const, reason: dispatchFailure }),
    });
  }

  private async queueCommand(
    scope: ChatScopeKey,
    envelope: ChatCommandEnvelope,
    options?: TrustedChatCommandExecutionOptions,
  ): Promise<ChatCommandResult> {
    const canCommit = options?.canCommitSend;
    assertChatPairingAuthorized(canCommit);
    const {
      getChatQueueService,
      QUEUE_ENTRY_REVISION_CONFLICT_REASON,
      STEER_REQUEUED_REASON,
    } = await import('./chat-queue-service');
    const queue = getChatQueueService();
    const command = envelope.command;
    if (
      command.type !== 'chat.edit_queued_message' &&
      command.type !== 'chat.move_queued_message' &&
      command.type !== 'chat.cancel_queued_message' &&
      command.type !== 'chat.steer_queued_message' &&
      command.type !== 'chat.force_queued_message' &&
      command.type !== 'chat.set_queued_message_edit_lock'
    ) {
      return commandResult(
        envelope,
        await this.repository.getRevision(scope),
        'rejected',
      );
    }
    const chatId = command.chatId;
    const legacyEffort =
      options?.legacyCodexEffort &&
      (command.type === 'chat.force_queued_message' ||
        command.type === 'chat.steer_queued_message');
    const checkCompatible = async (): Promise<void> => {
      if (
        await this.hasLegacyIncompatibleEffort(
          scope,
          chatId,
          command.queuedMessageId,
        )
      )
        throw new LegacyEffortRefusal();
    };
    if (legacyEffort) await checkCompatible();
    const durableCommandResult = {
      commandId: envelope.commandId,
      outcome: 'applied' as const,
      entityId: chatId,
      ...(command.type === 'chat.steer_queued_message' &&
      command.agentSteeringActor
        ? { agentSteeringActor: command.agentSteeringActor }
        : {}),
    };
    await this.repository.assertExpectedRevision(
      scope,
      expectedRevisionForCommand(envelope),
    );
    assertChatPairingAuthorized(canCommit);
    const guard: ChatQueueEntryGuard | undefined = legacyEffort
      ? {
          entryRevision: command.queuedMessageRevision,
          legacyCodexEffort: true,
          beforeSteer: checkCompatible,
          admitForce: (request) =>
            this.acquireLegacyEffortAdmission(
              { ...scope, chatId },
              { entryId: command.queuedMessageId, request },
            ),
          beforeInterrupt: () => {
            const { projectId, worktreeId } = scope;
            const state = getChatTurnOwnership().getSnapshot({
              ...scope,
              chatId,
            });
            const root = (state.receipt ?? state.committed)?.state.current
              ?.userMessageId;
            const applied =
              root === undefined
                ? undefined
                : getSession(
                    projectId,
                    worktreeId,
                    chatId,
                  )?.getAppliedCodexThinkingLevel?.(root);
            if (
              (applied ??
                getSessionTurnSettings(projectId, worktreeId, chatId)
                  ?.thinkingLevel) === 'persistent'
            )
              throw new LegacyEffortRefusal();
          },
        }
      : command.queuedMessageRevision === undefined
        ? undefined
        : { entryRevision: command.queuedMessageRevision };
    const guardArgs: [] | [ChatQueueEntryGuard] = guard ? [guard] : [];
    const actorArgs: [
      guard?: ChatQueueEntryGuard,
      canCommit?: ChatPairingCheck,
    ] = canCommit ? [guard, canCommit] : guardArgs;
    const holdOwner = canCommit ? options?.remoteHoldOwner : undefined;
    const editActorArgs: [
      guard?: ChatQueueEntryGuard,
      canCommit?: ChatPairingCheck,
      holdOwner?: string,
    ] = canCommit ? [guard, canCommit, holdOwner] : guardArgs;
    const lockActorArgs: [canCommit?: ChatPairingCheck, holdOwner?: string] =
      canCommit ? [canCommit, holdOwner] : [];
    let queueResult: 'applied' | 'not_found' | 'busy' | 'conflict' | 'requeued';
    if (command.type === 'chat.edit_queued_message') {
      if (pendingWindowMessage() === envelope.commandId) {
        editActorArgs[0] = {
          ...guard,
          beforeEdit: (): void => checkWindowSend(envelope.commandId, true),
        };
      }
      queueResult = await queue.edit(
        {
          ...scope,
          chatId: command.chatId,
          entryId: command.queuedMessageId,
          text: command.text,
          ...(command.fileReferences
            ? { fileReferences: command.fileReferences }
            : {}),
          ...(command.attachmentPaths
            ? { attachmentPaths: command.attachmentPaths }
            : {}),
          ...(command.attachmentPromptContexts
            ? { attachmentPromptContexts: command.attachmentPromptContexts }
            : {}),
          ...(command.inputMode ? { inputMode: command.inputMode } : {}),
          ...(options?.remoteInput === true
            ? {
                remoteInput: true as const,
                ...(options.remoteSenderLabel
                  ? { remoteSenderLabel: options.remoteSenderLabel }
                  : {}),
              }
            : {}),
        },
        durableCommandResult,
        envelope.origin === 'portal' ||
          (options?.remoteInput === true &&
            command.attachmentPaths === undefined &&
            command.fileReferences === undefined &&
            command.attachmentPromptContexts === undefined)
          ? 'preserve'
          : 'replace',
        ...editActorArgs,
      );
    } else if (command.type === 'chat.move_queued_message') {
      queueResult = await queue.move(
        { ...scope, chatId: command.chatId },
        command.queuedMessageId,
        command.beforeQueuedMessageId,
        durableCommandResult,
        ...actorArgs,
      );
    } else if (command.type === 'chat.cancel_queued_message') {
      queueResult =
        options?.queueLiveRowsOnly === true
          ? await queue.cancel(
              { ...scope, chatId: command.chatId },
              command.queuedMessageId,
              durableCommandResult,
              guard,
              canCommit,
              true,
            )
          : await queue.cancel(
              { ...scope, chatId: command.chatId },
              command.queuedMessageId,
              durableCommandResult,
              ...actorArgs,
            );
    } else if (command.type === 'chat.steer_queued_message') {
      const commandAttempt = this.commandAttempts.get(envelope);
      queueResult = await queue.steer(
        { ...scope, chatId: command.chatId },
        command.queuedMessageId,
        commandAttempt === undefined
          ? durableCommandResult
          : { ...durableCommandResult, commandAttempt },
        ...actorArgs,
      );
    } else if (command.type === 'chat.set_queued_message_edit_lock') {
      try {
        queueResult = await queue.setEditLock(
          { ...scope, chatId: command.chatId },
          command.queuedMessageId,
          command.locked,
          command.acquisitionId,
          guard,
          ...lockActorArgs,
        );
      } catch (error) {
        if (
          readErrorClassification(error)?.code === 'input.remote_edit_refused'
        )
          throw error;
        return commandResult(
          envelope,
          await this.repository.getRevision(scope),
          'rejected',
          {
            reason:
              error instanceof Error && error.message
                ? error.message
                : 'This message is no longer available to edit.',
          },
        );
      }
    } else {
      queueResult = await queue.force(
        { ...scope, chatId: command.chatId },
        command.queuedMessageId,
        durableCommandResult,
        guard,
        canCommit,
        options?.releaseHold,
      );
    }
    if (queueResult === 'conflict')
      return commandResult(
        envelope,
        await this.repository.getRevision(scope),
        'conflict',
        { reason: QUEUE_ENTRY_REVISION_CONFLICT_REASON },
      );
    if (queueResult === 'requeued')
      return commandResult(
        envelope,
        await this.repository.getRevision(scope),
        'rejected',
        { reason: STEER_REQUEUED_REASON },
      );
    if (queueResult !== 'applied') {
      return commandResult(
        envelope,
        await this.repository.getRevision(scope),
        queueResult === 'not_found' ? 'not_found' : 'rejected',
        queueResult !== 'busy'
          ? undefined
          : command.type === 'chat.move_queued_message'
            ? {
                reason:
                  'The queue cannot be reordered while a message is being edited or dispatched',
              }
            : { reason: 'The queued message is currently being dispatched' },
      );
    }
    return commandResult(
      envelope,
      await this.repository.getRevision(scope),
      'applied',
      { entityId: chatId },
    );
  }

  private async refuseRemoteQuestionAnswer(
    scope: ChatScopeKey,
    envelope: ChatCommandEnvelope,
    target: { chatId: string; questionId: string },
    options: TrustedChatCommandExecutionOptions,
  ): Promise<ChatCommandResult | null> {
    if (options.remoteController !== true) return null;
    const state = await this.repository.getState(scope);
    if (
      !remoteQuestionAnswerRefused(
        state.tabsFile.pendingQuestions,
        target.chatId,
        target.questionId,
      )
    )
      return null;
    return commandResult(
      envelope,
      await this.repository.getRevision(scope),
      'rejected',
      { reason: REMOTE_QUESTION_ANSWER_REFUSAL },
    );
  }

  private async answerQuestion(
    scope: ChatScopeKey,
    envelope: ChatCommandEnvelope,
    dismiss: boolean,
    options: TrustedChatCommandExecutionOptions,
  ): Promise<ChatCommandResult> {
    const command = envelope.command;
    if (
      command.type !== 'chat.answer_question' &&
      command.type !== 'chat.dismiss_question'
    ) {
      return commandResult(
        envelope,
        await this.repository.getRevision(scope),
        'rejected',
      );
    }
    const key = JSON.stringify([
      scope.projectId,
      scope.worktreeId,
      command.chatId,
      command.questionId,
    ]);
    for (
      let previous = this.questionSettlementsInFlight.get(key);
      previous;
      previous = this.questionSettlementsInFlight.get(key)
    ) {
      await previous.catch(() => undefined);
    }
    const settlement = this.settleQuestion(
      scope,
      envelope,
      command,
      dismiss,
      options,
    );
    this.questionSettlementsInFlight.set(key, settlement);
    try {
      return await settlement;
    } finally {
      if (this.questionSettlementsInFlight.get(key) === settlement)
        this.questionSettlementsInFlight.delete(key);
    }
  }

  private async settleQuestion(
    scope: ChatScopeKey,
    envelope: ChatCommandEnvelope,
    command: Extract<
      ChatCommand,
      { type: 'chat.answer_question' | 'chat.dismiss_question' }
    >,
    dismiss: boolean,
    options: TrustedChatCommandExecutionOptions,
  ): Promise<ChatCommandResult> {
    const remoteRefusal = await this.refuseRemoteQuestionAnswer(
      scope,
      envelope,
      command,
      options,
    );
    if (remoteRefusal) return remoteRefusal;
    let question: PersistedPendingQuestion | undefined;
    let noOpOutcome: 'not_found' | 'already_applied' | 'rejected' | undefined;
    let noOpReason: string | undefined;
    let waitRequestId: string | undefined;
    const canCommit = options.canCommitSend;
    try {
      assertChatPairingAuthorized(
        canCommit,
        CHAT_ANSWER_AUTHORIZATION_REVOKED_MESSAGE,
      );
      const state = await this.repository.getState(scope);
      const secretRequest = state.tabsFile.pendingQuestions?.find(
        (candidate) =>
          candidate.chatId === command.chatId &&
          (candidate.requestId === command.questionId ||
            candidate.toolUseId === command.questionId) &&
          candidate.questions.some(
            (question) => question.secretRequest !== undefined,
          ),
      );
      if (secretRequest && options.secretRequestSettlement !== true)
        return commandResult(
          envelope,
          await this.repository.getRevision(scope),
          'rejected',
        );
      const ownedQuestion = state.tabsFile.pendingQuestions?.find(
        (candidate) =>
          candidate.chatId === command.chatId &&
          candidate.questionOwner !== undefined &&
          (candidate.requestId === command.questionId ||
            candidate.toolUseId === command.questionId),
      );
      if (isQuestionForOtherOwner(ownedQuestion))
        return commandResult(
          envelope,
          await this.repository.getRevision(scope),
          'rejected',
          { reason: OTHER_QUESTION_OWNER_MESSAGE },
        );
      const ownerBound = ownedQuestion !== undefined;
      if (!dismiss && command.type === 'chat.answer_question') {
        const pending = state.tabsFile.pendingQuestions?.find(
          (candidate) =>
            candidate.chatId === command.chatId &&
            candidate.requestId === command.questionId,
        );
        if (pending?.delivery === 'async') {
          if (pending.answeredAt !== undefined)
            return commandResult(
              envelope,
              await this.repository.getRevision(scope),
              'already_applied',
            );
          if (command.answers.length !== pending.questions.length)
            throw new Error('Answer every question before submitting');
          const answers = pending.questions.map((question, index) => {
            const answer = command.answers[index];
            if (
              !answer ||
              (answer.questionId !== undefined &&
                answer.questionId !== question.id) ||
              answer.selectedOptions.length > 1 ||
              answer.selectedOptions.some(
                (option) => !question.options.includes(option),
              ) ||
              (!answer.selectedOptions.length && !answer.freeformText?.trim())
            )
              throw new Error('Invalid question answer');
            return {
              ...answer,
              questionId: question.id,
              question: question.question,
            };
          });
          return await this.sendMessage(
            scope,
            {
              ...envelope,
              command: {
                type: 'chat.send_message',
                chatId: command.chatId,
                userMessageId: `answer-${envelope.commandId}`,
                text: formatAskUserAnswers(answers),
                ...(options.agentSent ? { agentSent: options.agentSent } : {}),
              },
            },
            options,
            { kind: 'async', questionId: pending.requestId, answers },
          );
        }
        if (
          pending &&
          !secretRequest &&
          options.staleQuestionSettlement === true &&
          options.answeredByPerson === true &&
          options.agentSent === undefined &&
          options.remoteController !== true &&
          options.remoteInput !== true &&
          options.canCommitSend === undefined &&
          !isPendingRequestOpen(pending.requestId)
        ) {
          if (pending.answeredAt !== undefined)
            return commandResult(
              envelope,
              await this.repository.getRevision(scope),
              'already_applied',
            );
          if (
            command.answers.length !== pending.questions.length ||
            command.answers.some(
              (answer, index) =>
                !answer ||
                !Array.isArray(answer.selectedOptions) ||
                answer.selectedOptions.some(
                  (option) => typeof option !== 'string',
                ) ||
                (answer.freeformText !== undefined &&
                  typeof answer.freeformText !== 'string') ||
                (answer.questionId !== undefined &&
                  answer.questionId !== pending.questions[index]?.id),
            )
          )
            throw new Error('Invalid question answer');
          const error = validateQuestionControlAnswers(
            pending.questions,
            command.answers,
          );
          if (error) throw new Error(error);
          const answers = persistedBlockingAnswers(
            pending,
            command.answers,
            true,
          );
          const result = await this.sendMessage(
            scope,
            {
              ...envelope,
              command: {
                type: 'chat.send_message',
                chatId: command.chatId,
                userMessageId: `answer-${envelope.commandId}`,
                text: formatAskUserAnswers(answers),
              },
            },
            options,
            { kind: 'stale', question: pending, answers },
          );
          if (result.outcome !== 'applied') return result;
          this.observeTurnPause({
            ...scope,
            chatId: command.chatId,
            type: 'PauseClosed',
            ownerKind: 'question',
            ownerId: pending.requestId,
            atMs: this.now(),
          });
          const accepted = { ...result, sentAsMessage: true as const };
          return accepted;
        }
      }
      const pauseQuestion = (state.tabsFile.pendingQuestions ?? []).find(
        (candidate) =>
          candidate.chatId === command.chatId &&
          (candidate.requestId === command.questionId ||
            candidate.toolUseId === command.questionId),
      );
      const pauseClosed = {
        ...scope,
        chatId: command.chatId,
        type: 'PauseClosed' as const,
        ownerKind: 'question' as const,
        ownerId: pauseQuestion?.requestId ?? command.questionId,
        atMs: this.now(),
      };
      const closePauseAfterCommit =
        canCommit !== undefined ||
        ownerBound ||
        (dismiss &&
          pauseQuestion !== undefined &&
          !isPendingRequestOpen(pauseQuestion.requestId));
      if (!closePauseAfterCommit) this.observeTurnPause(pauseClosed);
      const commit = await this.transactWithTurnHandoff(
        scope,
        (current) => {
          const currentQuestion = (
            current.tabsFile.pendingQuestions ?? []
          ).find(
            (candidate) =>
              candidate.chatId === command.chatId &&
              (candidate.requestId === command.questionId ||
                candidate.toolUseId === command.questionId),
          );
          question = currentQuestion;
          if (!currentQuestion) {
            noOpOutcome = 'not_found';
            return [];
          }
          if (
            options.secretRequestSettlement !== true &&
            currentQuestion.questions.some(
              (entry) => entry.secretRequest !== undefined,
            )
          ) {
            noOpOutcome = 'rejected';
            return [];
          }
          if (
            command.type === 'chat.answer_question' &&
            isAskUserRequestCancelled(currentQuestion.requestId)
          ) {
            noOpOutcome = 'rejected';
            return [];
          }
          if (currentQuestion.answeredAt !== undefined) {
            noOpOutcome = 'already_applied';
            return [];
          }
          if (isQuestionForOtherOwner(currentQuestion)) {
            noOpOutcome = 'rejected';
            noOpReason = OTHER_QUESTION_OWNER_MESSAGE;
            return [];
          }
          if (
            command.type === 'chat.answer_question' &&
            currentQuestion.delivery !== 'async'
          ) {
            waitRequestId = currentQuestion.requestId;
            if (isPendingRequestClosed(waitRequestId)) {
              noOpOutcome = 'rejected';
              noOpReason = CHAT_ANSWER_WAIT_CLOSED_MESSAGE;
              return [];
            }
          }
          if (command.type === 'chat.answer_question') {
            const error = validateQuestionControlAnswers(
              currentQuestion.questions,
              command.answers,
            );
            if (error) throw new Error(error);
          }
          const persistedAnswers =
            command.type === 'chat.answer_question'
              ? persistedBlockingAnswers(currentQuestion, command.answers)
              : [];
          return dismiss && currentQuestion.delivery !== 'async'
            ? [
                {
                  type: 'pending_question.removed' as const,
                  requestId: currentQuestion.requestId,
                  chatId: currentQuestion.chatId,
                },
              ]
            : [
                {
                  type: 'pending_question.upserted' as const,
                  question: {
                    ...currentQuestion,
                    answers: persistedAnswers,
                    answeredAt: this.now(),
                    ...(dismiss ? { dismissedAt: this.now() } : {}),
                    ...(!dismiss && options.remoteInput === true
                      ? remoteAnswerTurn(
                          current.runtimeByChatId[command.chatId],
                        )
                      : {}),
                  },
                },
              ];
        },
        {
          source: 'renderer-command',
          mutationId: envelope.commandId,
          commandResult: {
            commandId: envelope.commandId,
            outcome: 'applied',
          },
          ...expectedRevisionOption(envelope),
          chatIds: [command.chatId],
          ...(canCommit || ownerBound || command.type === 'chat.answer_question'
            ? {
                beforePublish: (): void => {
                  if (isQuestionForOtherOwner(question))
                    throw new Error(OTHER_QUESTION_OWNER_MESSAGE);
                  if (canCommit)
                    assertChatPairingAuthorized(
                      canCommit,
                      CHAT_ANSWER_AUTHORIZATION_REVOKED_MESSAGE,
                    );
                  if (
                    waitRequestId !== undefined &&
                    isPendingRequestClosed(waitRequestId)
                  )
                    throw new Error(CHAT_ANSWER_WAIT_CLOSED_MESSAGE);
                },
              }
            : {}),
        },
        undefined,
        false,
        undefined,
        closePauseAfterCommit,
      );
      if (noOpOutcome) {
        return commandResult(envelope, commit.revision, noOpOutcome, {
          ...(question ? { entityId: question.requestId } : {}),
          ...(noOpReason ? { reason: noOpReason } : {}),
        });
      }
      if (!question) {
        return commandResult(envelope, commit.revision, 'rejected');
      }
      if (
        commit.applied &&
        closePauseAfterCommit &&
        question.delivery !== 'async'
      )
        this.observeTurnPause(pauseClosed);
      if (commit.applied) {
        if (question.delivery === 'async')
          return commandResult(envelope, commit.revision, 'applied', {
            entityId: question.requestId,
          });
        if (dismiss) rejectRequest(question.requestId, 'cancelled');
        else if (command.type === 'chat.answer_question') {
          const answeredBy =
            options.answeredByPerson === true && !options.agentSent
              ? 'person'
              : 'agent';
          resolveRequest(
            question.requestId,
            command.answers.map((answer) => ({ ...answer, answeredBy })),
          );
        }
      }
      return commandResult(envelope, commit.revision, 'applied', {
        entityId: question.requestId,
      });
    } catch (error) {
      const revision = await this.repository.getRevision(scope);
      return commandResult(
        envelope,
        revision,
        error instanceof ChatStateRevisionConflictError
          ? 'conflict'
          : 'rejected',
        { reason: error instanceof Error ? error.message : String(error) },
      );
    }
  }

  private async revokeWorkflowChatSecrets(
    scope: ChatScopeKey,
    chatIds: readonly string[],
  ): Promise<void> {
    const results = await Promise.allSettled(
      chatIds.map((chatId) =>
        revokeClosedChatSecretsDurably({ ...scope, chatId }),
      ),
    );
    if (results.some((result) => result.status === 'rejected')) {
      throw new Error('Could not revoke the closed workflow chat secrets.');
    }
  }

  private async reconcileWorkflowCloseSecrets(
    scope: ChatScopeKey,
    receipt: PersistedCommandReceipt | undefined,
  ): Promise<void> {
    if (
      !receipt ||
      receipt.retryAttempt !== undefined ||
      !(receipt.workflowClosedChatIds || receipt.archivedAt) ||
      !isWorkflowChatScope(scope.projectId, scope.worktreeId)
    ) {
      return;
    }
    await this.repository.transactWith(
      scope,
      async (current) => {
        const liveIds = new Set(current.tabsFile.tabs.map((tab) => tab.id));
        const closedIds =
          receipt.workflowClosedChatIds ??
          current.archivesFile.archived
            .filter((entry) => entry.archivedAt === receipt.archivedAt)
            .map((entry) => entry.tab.id);
        await this.revokeWorkflowChatSecrets(
          scope,
          closedIds.filter((id) => !liveIds.has(id)),
        );
        return [];
      },
      { source: 'renderer-command', requireDurableState: true },
    );
  }

  private async cleanupClosedChatSession(
    target: ChatScopeKey & { chatId: string },
    signal?: AbortSignal,
  ): Promise<void> {
    const { projectId, worktreeId, chatId } = target;
    const replay = chatCloseReplay(signal);
    const currentSession = captureCloseSession(target, signal);
    const cleanup = async (): Promise<void> => {
      while (replay?.paused) await replay.paused;
      if (!signal) return this.cleanupSession(target);
      if (currentSession()) await this.cleanupSession(target, signal);
    };
    try {
      await cleanup();
    } catch (error) {
      const retry = async (): Promise<void> => {
        try {
          if (!signal?.aborted) await cleanup();
        } catch (retryError: unknown) {
          logMainProcessWarn(
            `[chat-state] Provider cleanup retry failed for ${projectId}/${worktreeId}/${chatId}:`,
            retryError,
          );
          if (signal) throw retryError;
        }
      };
      logMainProcessWarn(
        `[chat-state] Provider cleanup failed; scheduled retry for ${projectId}/${worktreeId}/${chatId}:`,
        error,
      );
      if (signal || isPipelineEditorTurnTarget(projectId, worktreeId)) {
        await new Promise<void>((resolve, reject) => {
          this.schedule(() => {
            void retry().then(resolve, reject);
          }, 1_000);
        });
      } else {
        const timer = this.schedule(() => {
          void retry();
        }, 1_000);
        timer.unref?.();
      }
    }
  }

  private async closeTab(
    scope: ChatScopeKey,
    envelope: ChatCommandEnvelope,
    tabId: string,
    mode: 'archive' | 'discard_empty' | 'discard',
    canCommitCreate?: () => boolean,
    remoteCaller = false,
    beforeCommit?: ChatSendBeforeCommitCheck,
  ): Promise<ChatCommandResult> {
    const beforePublish = chatCreationPublishCheck(
      canCommitCreate,
      beforeCommit,
    );
    const workflow = isWorkflowChatScope(scope.projectId, scope.worktreeId);
    let outcome: ChatCommandResult['outcome'] = 'applied';
    let reason: string | undefined;
    let result: ChatCommandResult;
    try {
      const chatCloseBlockReason = await this.getChatCloseBlockReasonChecker();
      const archivedAt = mode === 'archive' ? this.now() : undefined;
      const archivedAtIso =
        archivedAt === undefined
          ? undefined
          : new Date(archivedAt).toISOString();
      const commit = await this.repository.transactWith(
        scope,
        (state) => {
          const tab = state.tabsFile.tabs.find(
            (candidate) => candidate.id === tabId,
          );
          if (!tab) {
            outcome = 'not_found';
            return [];
          }
          const runtime = state.runtimeByChatId[tabId];
          const runtimeActive =
            runtime !== undefined &&
            [
              'queued',
              'starting',
              'streaming',
              'awaiting_input',
              'completing',
            ].includes(runtime.status);
          const blockReason = chatCloseBlockReason(
            scope.projectId,
            scope.worktreeId,
            tabId,
          );
          const hasOtherActiveWork =
            runtimeActive ||
            hasPendingInputWork(tab.inputDelivery) ||
            (runtime?.queuedMessageIds.length ?? 0) > 0 ||
            tab.pendingPlanExit !== undefined;
          if (hasOtherActiveWork || blockReason !== null) {
            outcome = 'rejected';
            reason =
              blockReason === 'background'
                ? BACKGROUND_WORK_CHAT_REFUSAL
                : 'The chat cannot be closed while it has active, queued, or pending plan work';
            return [];
          }
          if (mode === 'discard_empty' && tab.messages.length > 0) {
            outcome = 'rejected';
            reason = 'Only a deliberately blank starter can be discarded';
            return [];
          }
          if (
            mode === 'discard' &&
            !isHardDeleteChatScope(scope.projectId, scope.worktreeId)
          ) {
            outcome = 'rejected';
            reason =
              'Only sentinel scopes that never archive can discard a used chat';
            return [];
          }
          const mutations: ChatCoreMutation[] = [
            { type: 'tab.removed', tabId },
          ];
          if (archivedAt !== undefined && archivedAtIso !== undefined) {
            const messages = settlePersistedInterruptedMessages(
              tab.messages,
              archivedAt,
              runtime,
            );
            const finalizedTab =
              messages === tab.messages ? tab : { ...tab, messages };
            mutations.push({
              type: 'archive.upserted',
              entry: {
                tab: finalizedTab,
                archivedAt: archivedAtIso,
                turnFence: archiveTurnFence(
                  finalizedTab,
                  this.turnHandoff.getState({ ...scope, chatId: tabId }) ??
                    runtime?.turn,
                  archivedAt,
                ),
                turnCount: countTurns(finalizedTab),
                ...('unread' in envelope.command && envelope.command.unread
                  ? { unread: true }
                  : {}),
              },
            });
          }
          const closeCommand =
            envelope.command.type === 'chat.close_tab'
              ? envelope.command
              : undefined;
          const replacementTabId =
            closeCommand?.replacementTab?.tabId ??
            closeCommand?.replacementTabId;
          if (replacementTabId && state.tabsFile.tabs.length === 1) {
            const replacementCommand = closeCommand?.replacementTab ?? {
              type: 'chat.create_tab' as const,
              tabId: replacementTabId,
            };
            const replacement = persistedChatTabFromCreateCommand(
              replacementCommand,
              new Date(this.now()).toISOString(),
              scope.projectId,
              remoteCaller,
            );
            mutations.push(
              { type: 'tab.created', tab: replacement },
              { type: 'tab.active_changed', activeTabId: replacement.id },
            );
          } else if (state.tabsFile.activeTabId === tabId) {
            const remainingTabs = state.tabsFile.tabs.filter(
              (candidate) => candidate.id !== tabId,
            );
            const successor = activeTabCloseSuccessor(
              state.tabsFile.tabs.find((candidate) => candidate.id === tabId),
              remainingTabs,
              remainingTabs[remainingTabs.length - 1],
              state.tabsFile.lastActiveEditableChatId,
            );
            if (successor) {
              const rememberedEditableTab = rememberedEditableTabAfterClose(
                remainingTabs,
                successor.id,
                state.tabsFile.lastActiveEditableChatId,
              );
              mutations.push({
                type: 'tab.active_changed',
                activeTabId: successor.id,
                ...(rememberedEditableTab
                  ? { lastActiveEditableChatId: rememberedEditableTab.id }
                  : {}),
              });
              const archivedUnread =
                envelope.command.type === 'chat.archive_tab' &&
                envelope.command.unread === true;
              if (successor.kind !== 'file' && !archivedUnread) {
                mutations.push({
                  type: 'tab.metadata_patched',
                  tabId: successor.id,
                  patch: {
                    unread: false,
                    attentionDismissedAt: this.now(),
                  },
                });
              }
            }
          }
          return mutations;
        },
        {
          ...{
            source: 'renderer-command',
            mutationId: envelope.commandId,
            commandResult: {
              commandId: envelope.commandId,
              outcome: 'applied',
              entityId: tabId,
              ...(archivedAtIso ? { archivedAt: archivedAtIso } : {}),
              ...(workflow ? { workflowClosedChatIds: [tabId] } : {}),
            },
            ...expectedRevisionOption(envelope),
          },
          chatIds: [tabId],
          ...(beforePublish ? { beforePublish } : {}),
        },
      );
      if (workflow && !commit.applied && outcome === 'applied')
        outcome = 'already_applied';
      result = commandResult(envelope, commit.revision, outcome, {
        ...(reason ? { reason } : {}),
        ...(outcome === 'applied' ? { entityId: tabId } : {}),
        ...(outcome === 'applied' && archivedAtIso
          ? { archivedAt: archivedAtIso }
          : {}),
      });
    } catch (error) {
      if (error instanceof ChatSendCommitRefusedError) throw error;
      const refusal = await this.primaryProtectedCommandResult(envelope, error);
      if (refusal) result = refusal;
      else {
        const revision = await this.repository.getRevision(scope);
        result = commandResult(
          envelope,
          revision,
          error instanceof ChatStateRevisionConflictError
            ? 'conflict'
            : 'rejected',
          { reason: error instanceof Error ? error.message : String(error) },
        );
      }
    }
    if (result.outcome === 'applied') {
      if (workflow) await revokeClosedChatSecrets({ ...scope, chatId: tabId });
      await this.teardownClosedTab(scope, envelope, tabId);
    }
    return result;
  }

  private async teardownClosedTab(
    scope: ChatScopeKey,
    envelope: ChatCommandEnvelope,
    tabId: string,
  ): Promise<void> {
    await this.settleHeldSendsOfChat(scope, tabId);
    if (
      envelope.command.type !== 'chat.archive_tab' ||
      envelope.command.keepSession !== true
    ) {
      await this.cleanupClosedChatSession({ ...scope, chatId: tabId });
      return;
    }
    const { releaseArchivedChatSessionWhenIdle } =
      await import('../lib/archived-chat-session-release');
    markChatSessionIdle(scope.projectId, scope.worktreeId, tabId);
    releaseArchivedChatSessionWhenIdle({ ...scope, chatId: tabId }, this);
  }

  public async teardownChatClosedOnDaemon(
    target: ChatScopeKey & { chatId: string },
    keepSession: boolean,
    signal?: AbortSignal,
  ): Promise<void> {
    const scope = {
      projectId: target.projectId,
      worktreeId: target.worktreeId,
    };
    const replay = chatCloseReplay(signal);
    const currentSession = captureCloseSession(target, signal);
    if (signal?.aborted) return;
    await this.settleHeldSendsOfChat(scope, target.chatId);
    while (replay?.paused) await replay.paused;
    if (!currentSession()) return;
    if (!keepSession) {
      await this.cleanupClosedChatSession(target, signal);
      return;
    }
    const { releaseArchivedChatSessionWhenIdle } =
      await import('../lib/archived-chat-session-release');
    while (replay?.paused) await replay.paused;
    if (!currentSession()) return;
    markChatSessionIdle(target.projectId, target.worktreeId, target.chatId);
    releaseArchivedChatSessionWhenIdle(target, this);
  }

  private startCommitWait(commit: ChatStateCommit): ChatWaitOperation {
    return startChatWaitOperation({
      name: 'chat_state.publish_commit',
      scope: { projectId: commit.projectId, worktreeId: commit.worktreeId },
      queueDepth: 0,
      bounded: true,
      record: this.recordDiagnostic,
    });
  }

  private async publishCommit(
    commit: ChatStateCommit,
    wait: ChatWaitOperation = this.startCommitWait(commit),
  ): Promise<void> {
    wait.phase('commit_projection');
    try {
      const publicationCompleted = await this.publishCommitStages(commit, wait);
      wait.finish(publicationCompleted ? 'completed' : 'failed');
    } catch (error) {
      wait.finish('failed');
      throw error;
    }
  }

  private async publishCommitStages(
    commit: ChatStateCommit,
    wait: ChatWaitOperation,
  ): Promise<boolean> {
    const projectionScopeKey = `${commit.projectId}\u0000${commit.worktreeId}`;
    const readmissionRemovedTabIds =
      this.scopesAwaitingProjectionReadmission.get(projectionScopeKey);
    if (readmissionRemovedTabIds) {
      this.scopesAwaitingProjectionReadmission.delete(projectionScopeKey);
      const abandoned = this.pendingChatTabsProjections.get(projectionScopeKey);
      if (abandoned) {
        abandoned.changedTabIds.forEach((id) =>
          readmissionRemovedTabIds.add(id),
        );
        abandoned.removedTabIds.forEach((id) =>
          readmissionRemovedTabIds.add(id),
        );
        this.pendingChatTabsProjections.delete(projectionScopeKey);
      }
      this.projectionGenerationByScope.set(
        projectionScopeKey,
        (this.projectionGenerationByScope.get(projectionScopeKey) ?? 0) + 1,
      );
      this.latestProjectionCommitRevisionByScope.delete(projectionScopeKey);
      this.runningChatTabsProjections.delete(projectionScopeKey);
      this.activeChatTabsProjections.delete(projectionScopeKey);
      this.chatTabsProjectionFailures.delete(projectionScopeKey);
    }
    this.latestProjectionCommitRevisionByScope.set(
      projectionScopeKey,
      Math.max(
        this.latestProjectionCommitRevisionByScope.get(projectionScopeKey) ?? 0,
        commit.revision,
      ),
    );
    const changedTabIds = new Set<string>();
    const removedTabIds = new Set<string>();
    for (const mutation of commit.record.mutations) {
      switch (mutation.type) {
        case 'tab.created':
          changedTabIds.add(mutation.tab.id);
          break;
        case 'archive.upserted': {
          const archivedScope = {
            projectId: commit.projectId,
            worktreeId: commit.worktreeId,
            chatId: mutation.entry.tab.id,
          };
          if (
            !isFreshArchivedStart(
              mutation.entry,
              this.turnHandoff.getState(archivedScope),
            )
          )
            this.turnHandoff.invalidate(archivedScope);
          this.persistedBackgroundSnapshotRequests.delete(
            JSON.stringify([
              commit.projectId,
              commit.worktreeId,
              mutation.entry.tab.id,
            ]),
          );
          break;
        }
        case 'tab.metadata_patched':
          changedTabIds.add(mutation.tabId);
          break;
        case 'message.upserted':
        case 'message.removed':
        case 'messages.replaced':
        case 'runtime.patched':
          changedTabIds.add(mutation.chatId);
          break;
        case 'pending_question.upserted':
          this.pendingQuestionScopes.set(mutation.question.requestId, {
            projectId: commit.projectId,
            worktreeId: commit.worktreeId,
            chatId: mutation.question.chatId,
          });
          changedTabIds.add(mutation.question.chatId);
          break;
        case 'pending_question.removed':
          this.pendingQuestionScopes.delete(mutation.requestId);
          clearAskUserRequestCancellation(mutation.requestId);
          changedTabIds.add(mutation.chatId);
          break;
        case 'tab.removed': {
          if (isPipelineEditorTurnTarget(commit.projectId, commit.worktreeId))
            void cancelChatTurnPreparations({
              projectId: commit.projectId,
              worktreeId: commit.worktreeId,
              chatId: mutation.tabId,
            });
          const origin = {
            projectId: commit.projectId,
            worktreeId: commit.worktreeId,
            chatTabId: mutation.tabId,
          };
          try {
            browserHandoffs.releaseOrigin(origin);
          } catch (error) {
            logMainProcessWarn(
              '[chat-state] Removed chat browser handoff cleanup failed:',
              error,
            );
          }
          try {
            forgetPresentationChat(presentationChatKey(origin));
          } catch (error) {
            logMainProcessWarn(
              '[chat-state] Removed chat presentation cleanup failed:',
              error,
            );
          }
          this.turnHandoff.invalidate({
            projectId: commit.projectId,
            worktreeId: commit.worktreeId,
            chatId: mutation.tabId,
          });
          this.persistedBackgroundSnapshotRequests.delete(
            JSON.stringify([
              commit.projectId,
              commit.worktreeId,
              mutation.tabId,
            ]),
          );
          changedTabIds.delete(mutation.tabId);
          removedTabIds.add(mutation.tabId);
          break;
        }
        default:
          break;
      }
    }
    publishForeignChatActivity({
      projectId: commit.projectId,
      worktreeId: commit.worktreeId,
      tabs: commit.state.tabsFile.tabs.filter((tab): boolean =>
        changedTabIds.has(tab.id),
      ),
      runtimeByChatId: commit.state.runtimeByChatId,
      removedTabIds: Array.from(removedTabIds),
    });
    const delta = {
      changedTabIds: Array.from(changedTabIds),
      removedTabIds: Array.from(removedTabIds),
    };
    wait.phase('required_materialization');
    let publicationCompleted = true;
    try {
      await ensureChatTabsRequiredDurability(
        commit.projectId,
        commit.worktreeId,
        commit.state.tabsFile,
        delta,
        commit.revision,
      );
    } catch (error) {
      publicationCompleted = false;
      wait.failPhase();
      const retry = this.schedule(() => {
        void (async (): Promise<void> => {
          try {
            await ensureChatTabsRequiredDurability(
              commit.projectId,
              commit.worktreeId,
              commit.state.tabsFile,
              delta,
              commit.revision,
            );
          } catch (retryError) {
            logMainProcessWarn(
              `[chat-state] Required durability retry failed at revision ${commit.revision}:`,
              retryError,
            );
          }
        })();
      }, 100);
      retry.unref?.();
      logMainProcessWarn(
        `[chat-state] Required durability failed; scheduled retry at revision ${commit.revision}:`,
        error,
      );
    }
    const event = chatStateChangedEventFromCommit(
      commit,
      this.createId(),
      toArchivedChatSummary,
      changedTabIds,
    );
    wait.phase('subscriber_publication');
    for (const listener of Array.from(this.listeners)) {
      try {
        listener(event);
      } catch {
        publicationCompleted = false;
        const retry = setTimeout(() => {
          try {
            if (this.listeners.has(listener)) listener(event);
          } catch {}
        }, 100);
        retry.unref?.();
      }
    }
    this.queueChatTabsProjection(commit, delta, readmissionRemovedTabIds);
    return publicationCompleted;
  }

  private queueChatTabsProjection(
    commit: ChatStateCommit,
    delta: ChatTabsWriteDelta,
    readmissionRemovedTabIds?: ReadonlySet<string>,
  ): void {
    const key = `${commit.projectId}\u0000${commit.worktreeId}`;
    let pending = this.pendingChatTabsProjections.get(key);
    if (!pending) {
      pending = {
        projectId: commit.projectId,
        worktreeId: commit.worktreeId,
        revision: commit.revision,
        data: commit.state.tabsFile,
        changedTabIds: new Set(),
        removedTabIds: new Set(),
        changedTabs: new Map(),
      };
      this.pendingChatTabsProjections.set(key, pending);
    }
    pending.revision = commit.revision;
    pending.data = commit.state.tabsFile;
    readmissionRemovedTabIds?.forEach((id) => {
      pending.changedTabIds.delete(id);
      pending.changedTabs.delete(id);
      pending.removedTabIds.add(id);
    });
    const tabsById = new Map(
      commit.state.tabsFile.tabs.map((tab) => [tab.id, tab]),
    );
    for (const id of delta.changedTabIds) {
      pending.removedTabIds.delete(id);
      pending.changedTabIds.add(id);
      const tab = tabsById.get(id);
      if (tab) pending.changedTabs.set(id, tab);
      else pending.changedTabs.delete(id);
    }
    for (const id of delta.removedTabIds) {
      pending.changedTabIds.delete(id);
      pending.changedTabs.delete(id);
      pending.removedTabIds.add(id);
    }
    if (!this.runningChatTabsProjections.has(key)) {
      outsideW5LockFreeStep(() =>
        queueMicrotask(() => void this.drainChatTabsProjections(key)),
      );
    }
  }

  private async drainChatTabsProjections(key: string): Promise<void> {
    const generation = this.projectionGenerationByScope.get(key) ?? 0;
    if (this.runningChatTabsProjections.has(key)) return;
    this.runningChatTabsProjections.set(key, generation);
    try {
      let pending = this.pendingChatTabsProjections.get(key);
      while (pending) {
        if ((this.projectionGenerationByScope.get(key) ?? 0) !== generation)
          return;
        this.pendingChatTabsProjections.delete(key);
        if (
          (this.latestProjectionCommitRevisionByScope.get(key) ?? 0) >
          pending.revision
        ) {
          const newer = this.pendingChatTabsProjections.get(key);
          if (!newer) {
            this.pendingChatTabsProjections.set(key, pending);
            return;
          }
          this.mergeChatTabsProjectionDeltas(pending, newer);
          pending = newer;
          continue;
        }
        const projection = pending;
        const data = {
          ...projection.data,
          tabs: projection.data.tabs.map(
            (tab) => projection.changedTabs.get(tab.id) ?? tab,
          ),
        };
        const delta = {
          changedTabIds: Array.from(projection.changedTabIds),
          removedTabIds: Array.from(projection.removedTabIds),
        };
        const active = { generation, projection };
        this.activeChatTabsProjections.set(key, active);
        try {
          await notifyChatTabsMaterialized(
            projection.projectId,
            projection.worktreeId,
            data,
            delta,
            projection.revision,
            () =>
              (this.projectionGenerationByScope.get(key) ?? 0) === generation &&
              this.latestProjectionCommitRevisionByScope.get(key) ===
                projection.revision,
          );
          if ((this.projectionGenerationByScope.get(key) ?? 0) !== generation)
            return;
          this.chatTabsProjectionFailures.delete(key);
          if (
            (this.latestProjectionCommitRevisionByScope.get(key) ?? 0) >
            projection.revision
          ) {
            const newer = this.pendingChatTabsProjections.get(key);
            if (newer) {
              this.mergeChatTabsProjectionDeltas(projection, newer);
            } else {
              this.pendingChatTabsProjections.set(key, projection);
              return;
            }
          }
        } catch (error) {
          if ((this.projectionGenerationByScope.get(key) ?? 0) !== generation)
            return;
          const newer = this.pendingChatTabsProjections.get(key);
          if (newer) {
            this.mergeChatTabsProjectionDeltas(projection, newer);
          } else {
            this.pendingChatTabsProjections.set(key, projection);
          }
          const failures = (this.chatTabsProjectionFailures.get(key) ?? 0) + 1;
          this.chatTabsProjectionFailures.set(key, failures);
          const delay = Math.min(100 * 2 ** Math.min(failures - 1, 9), 30_000);
          const retry = this.schedule(() => {
            if ((this.projectionGenerationByScope.get(key) ?? 0) === generation)
              void this.drainChatTabsProjections(key);
          }, delay);
          retry.unref?.();
          logMainProcessWarn(
            `[chat-state] Auxiliary projection failed at revision ${projection.revision}; retry scheduled:`,
            error,
          );
          return;
        } finally {
          if (this.activeChatTabsProjections.get(key) === active)
            this.activeChatTabsProjections.delete(key);
        }
        pending = this.pendingChatTabsProjections.get(key);
      }
    } finally {
      if (this.runningChatTabsProjections.get(key) === generation)
        this.runningChatTabsProjections.delete(key);
    }
  }

  private mergeChatTabsProjectionDeltas(
    older: PendingChatTabsProjection,
    newer: PendingChatTabsProjection,
  ): void {
    for (const id of Array.from(older.changedTabIds)) {
      if (newer.changedTabIds.has(id) || newer.removedTabIds.has(id)) continue;
      newer.changedTabIds.add(id);
      const tab = older.changedTabs.get(id);
      if (tab) newer.changedTabs.set(id, tab);
    }
    for (const id of Array.from(older.removedTabIds)) {
      if (newer.changedTabIds.has(id) || newer.removedTabIds.has(id)) continue;
      newer.removedTabIds.add(id);
    }
  }
}

let chatStateService: ChatStateService | undefined;

function forwardTurnLifecycle(event: ChatTurnLifecycleEvent): void {
  try {
    chatStateService?.observeTurnLifecycle(event);
  } catch {}
}

function lookupEndedTurn(scope: ChatTurnStateScope, turnId: string): boolean {
  return chatStateService?.hasEndedTurn(scope, turnId) === true;
}

let unbindTurnOwnership: (() => void) | undefined;

function replaceChatStateService(next: ChatStateService | undefined): void {
  if (chatStateService !== next) {
    unbindTurnOwnership?.();
    unbindTurnOwnership = undefined;
    chatStateService?.disposeTurnHandoff();
  }
  chatStateService = next;
  if (next && !unbindTurnOwnership)
    unbindTurnOwnership = bindChatTurnOwnership(next, (scope) =>
      next.loadCommittedTurnState(scope),
    );
  setTurnLifecycleSink(next ? forwardTurnLifecycle : null);
  setTurnLifecycleEndedLookup(next ? lookupEndedTurn : null);
}

export function getChatStateService(): ChatStateService {
  if (!chatStateService) {
    assertChatStateConstructionAllowed();
    if (!MAIN_MAY_HOST_CHATS) throw chatStateConstructionRefusal();
    const service = new ChatStateService({
      claudeToolNames: new Set([
        CANOPY_INJECTED_TOOL_REGISTRY.show_visual.claudeToolName,
      ]),
      codexToolNames: new Set([
        CANOPY_INJECTED_TOOL_REGISTRY.show_visual.codexToolName,
      ]),
      cursorToolUse: hasTrustedVisualToolUse,
    });
    replaceChatStateService(service);
    installChatTranscriptRewriteDiagnosticSink((record): void => {
      void import('../observability/ingest')
        .then(({ getExecutionObservabilityIngest }) => {
          getExecutionObservabilityIngest().recordAppDiagnostic(record);
        })
        .catch(() => {});
    });
    installChatTranscriptRewriteRateDiagnosticSink((record): void => {
      void import('../observability/ingest')
        .then(({ getExecutionObservabilityIngest }) => {
          getExecutionObservabilityIngest().recordAppDiagnostic(record);
        })
        .catch(() => {});
    });
    return service;
  }
  return chatStateService;
}

export function getAdmittedChatStateService(): ChatStateService | null {
  return isChatStateConstructionAdmitted() ? getChatStateService() : null;
}

export function resetChatStateServiceForTests(next?: ChatStateService): void {
  replaceChatStateService(next);
}

export async function commitCodexRepairThreadId(
  target: ChatScopeKey & { chatId: string },
  sourceId: string,
  replacementId: string,
  canCommit: () => boolean,
): Promise<boolean> {
  if (!isChatStateConstructionAdmitted()) {
    const { storeRepairedCodexThread } =
      await import('../canopy-runtime/main-hosted-running-turn');
    return storeRepairedCodexThread(target, sourceId, replacementId, canCommit);
  }
  const { updated } = await getChatStateService().updateCompatibilityTab(
    { projectId: target.projectId, worktreeId: target.worktreeId },
    target.chatId,
    (tab) =>
      tab.sdkSessionId === sourceId && !tab.readOnly && canCommit()
        ? { ...tab, sdkSessionId: replacementId }
        : null,
    undefined,
    { metadataOnly: true },
  );
  return updated;
}

export function readChatWatcherSnapshot(
  target: ChatScopeKey,
): Promise<ChatStateSnapshot> {
  return getChatStateService().getState(target);
}

export function consumeChatWatcherTranscript<T>(
  target: ChatScopeKey & { chatId: string },
  consume: (messages: AsyncIterable<PersistedChatMessage>) => Promise<T>,
): Promise<T> {
  return getChatStateService().consumeTranscript(
    target,
    target.chatId,
    false,
    consume,
  );
}
