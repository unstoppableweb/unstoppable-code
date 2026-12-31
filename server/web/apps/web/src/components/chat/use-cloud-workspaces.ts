'use client';

import { CLOUD_TURN_REQUEST_ID_HEADER } from '@/lib/backend-api/request-headers';
import { watchShownSidebarWorktreeRows } from '@/components/remote-control/sidebar/sidebar-worktree-rows';
import { reasoningPart } from '@/lib/cloud/cloud-tool-parts';

import { useWorkspaceContextOrganizations } from '@/components/WorkspaceContextOrganizationsProvider';
import { useTopUpFeePercent } from '@/components/top-up-fee-provider';

import { useCloudPullRequests } from './use-cloud-pull-requests';
import { useCloudTerminalRuntime } from './use-cloud-terminal-runtime';
import type {
  CloudChatCompactionRead,
  CloudChatMeter,
  CloudChatSettledTurn,
  DurableTerminalConnection,
} from '@canopy/app-state/core-cowork';
import { answerOfMeter, createAnswerRecorder } from './answer-recorder';
import { createTurnEnd, type TurnEndReactions } from './turn-end-gate';
import {
  activeBindingChatIds,
  boundCloudChatIds,
  cloudBindingSets,
  collapsedGroupWorktreeIds,
  listedV2ChatIds,
  NO_BACKGROUND_CHATS,
  parkedWorkReads,
  useWebCoreBackgroundChats,
  webCoreStreamingChatIds,
} from '@/components/chat/web-core-background-chats';
import { useCloudWorktreeChanges } from './use-cloud-worktree-changes';
import type { CapabilityUnavailable } from '@canopy/protocol/capability-bundle';
import {
  readCapabilityPruned,
  readCapabilityUnavailable,
  type CloudCapabilityPruneNotice,
} from '@/lib/cloud-client/capability-unavailability';
import {
  clearCloudCapabilityWithdrawals,
  cloudCapabilityCatalogWorkspaceId,
  withdrawCloudCapabilities,
} from '@/lib/cloud-client/cloud-capability-catalog';

import { cloudWorkspaceLocalId } from '@/lib/cloud-client/cloud-snapshot';
import { useFirstScreen } from '@/components/first-screen/first-screen';
import {
  firstScreenBody,
  type FirstScreenRead,
} from '@/lib/first-screen/first-screen-payload';
import {
  CLOUD_RETAINED_PATH,
  CLOUD_WORKSPACES_PATH,
  modelCatalogPath,
  sharedChatListPath,
  sharedContainerListPath,
} from '@/lib/first-screen/first-screen-paths';
import { DEFAULT_ARCHIVE_RETENTION_DAYS } from '@canopy/protocol/archive-retention';
import {
  OLDER_FORMAT_CHAT_NOTICE_COPY,
  ownKeyLimitMessage,
} from '@canopy/ui-shared/components';

import {
  readPersistedRemoteControlTarget,
  readPersistedRemoteControlChatId,
} from '@/components/remote-control/remote-control-selection-persistence';
import { worktreeLocalIdOfProvisionalChatId } from '@/components/remote-control/provisional-chat-id';
import { CHAT_SHELL_SESSION_ID } from './chat-session-key';
import {
  discardMovedCloudWorktreeClientState,
  movedCloudWorktrees,
} from './cloud-worktree-move-client-state';
import {
  CloudRequestError,
  cloudRequestErrorFromResponse,
  readRetryAfterSeconds,
} from './cloud-request-error';
import {
  CLOUD_WORKSPACE_EXECUTION_UNAVAILABLE_MESSAGE,
  cloudWorktreeCreationRefusal,
  isCloudWorkspaceExecutionAvailable,
  readCloudWorkspaceRowExecution,
} from './cloud-workspace-execution';
import {
  readCloudWorktreeCreateClaims,
  recordCloudWorktreeCreateClaim,
  releaseCloudWorktreeCreateClaim,
} from './cloud-worktree-create-claims';
import {
  useCloudWorktreeLifecycle,
  type CloudWorktreeArchiveRequest,
  type CloudWorktreeAttention,
  type CloudWorktreeCreationControl,
  type CloudWorktreeLifecycleActions,
  type CloudWorktreeLifecycleState,
} from './use-cloud-worktree-lifecycle';
import type { CloudProjectArchiveBlock } from './use-cloud-project-archive-block';
import {
  WEB_CORE_OFFLINE_SEND,
  webCoreQueueRoute,
} from './web-core-queue-route';
import { CloudWorktreeArchivePausedError } from './cloud-worktree-lifecycle-requests';
import {
  forkChat,
  interruptTurnOverWebCore,
  keyedParams,
  readModelCatalogOverWebCore,
  requestWorktreeRead,
  requestWorktreeRetry,
  closeChatOverWebCore,
  renameChatOverWebCore,
  setChatAutoModelOverWebCore,
  withdrawFirstMessageOverWebCore,
  savePluginSelectionsOverWebCore,
  createChat,
  servesCloudModels,
  servesChatModelClear,
  servesTabClose,
  setChatModelOverWebCore,
  updateWorktreeOverWebCore,
  webCoreRequest,
  type CloudChatModelAnswer,
  type WebCoreChatTarget,
} from './web-core-requests';
import {
  webCoreChatScope,
  webCoreCommandScope,
} from './web-core-cloud-chat-thread';
import {
  createWorktreeOverWebCore,
  worktreeCreateFitsWebCore,
} from './web-core-worktree-create';
import {
  readUnboundCloudChatHistory,
  stopWebCoreCloudChatThread,
} from '@/lib/web-core-client/cloud-chat-threads';
import {
  createCoworkWorkspaceOverWebCore,
  servesWorkspaceCreate,
} from './web-core-workspace-create';
import {
  webCoreOnlineOrEnded,
  webCoreRefused,
  webCoreUnlessRefused,
  type WebCoreConnection,
} from '@/lib/web-core-client/web-core-connection';
import { readWorkspaceListingOverWebCore } from '@/lib/cloud-client/web-core-workspace-listing';
import type {
  SharedByMeChat,
  SharedWithMeChat,
} from '@canopy/protocol/canopy-core';
import {
  parseSharedByMeChats,
  parseSharedWithMeChats,
  sharedByMeOverWebCore,
  sharedChatsWebCore,
  sharedWithMeOverWebCore,
} from '@/lib/cloud-client/web-core-shared-chats';
import {
  CLOUD_WORKTREE_ACTION_FAILED_MESSAGE,
  cloudWorktreeActionFailureCopy,
  isConversationV2Unavailable,
  isDefiniteWorktreeCreateRefusal,
} from './cloud-worktree-presentation';
import type { CloudWorkspaceExecutionSummary } from '@/lib/cloud/cloud-repository-contracts';
import {
  isCloudWorktreeErrorCode,
  type CloudWorktreeCreationRead,
  type CloudWorktreeFirstMessageDto,
  type CloudWorktreeSummaryDto,
} from '@/lib/cloud/cloud-worktree-contracts';
import {
  CLOUD_WORKTREE_ERROR_COPY,
  CLOUD_WORKTREE_ERROR_RETRYABLE,
} from '@/lib/cloud/cloud-worktree-errors';
import {
  readWorktreeRows,
  readWorktreeSummary,
  withReadableWorktrees,
} from '@/lib/cloud-client/cloud-worktree-summaries';
import { isUuid } from '@/lib/uuid';
import type {
  RemoteControlWorktreeCreatePayload,
  RemoteControlWorktreeUpdatePayload,
} from '@canopy/protocol/remote-control/shell';
import type { WorktreeCreateResult } from '@canopy/app-core';
import {
  addProjectSourceOf,
  cloudRepositoryCreateAnswerOutcome,
  cloudWorkspaceCreateFailureFromError,
  cloudWorkspaceCreateFailureOutcome,
  cloudWorkspaceCreateRefusal,
  prepareCloudRepositoryCreate,
  readCloudRepositoryCreateCommand,
  type CloudWorkspaceCreateCommandPayload,
  type CloudWorkspaceCreateOutcome,
} from './cloud-workspace-create-payload';
import { requestCloudRepositoryCreate } from './cloud-repository-requests';
import {
  clearRepositoryCreateDraft,
  clearRepositoryCreateDraftForClaim,
  readRepositoryCreateClaim,
  writeRepositoryCreateDraft,
} from './cloud-repository-create-draft';
import { workspaceFileReferencesForMessage } from '@/lib/cloud/workspace-file-reference';
import { cloudFileReferencesForEditor } from '@/lib/remote-control/remote-file-references';
import { refreshCloudChatFiles } from '@/lib/cloud-client/cloud-workspace-files';
import {
  publishCloudItemGroupChange,
  subscribeCloudItemGroupChanges,
} from '@/lib/cloud-client/cloud-item-groups';
import {
  createCloudChatAnnouncementGate,
  subscribeCloudWorkspaceChanges,
  subscribeCloudWorkspaceChangesOverWebCore,
} from '@/lib/cloud-client/cloud-workspace-changes';
import type { CloudAttentionRealtimeSignal } from '@canopy/protocol/realtime';
import {
  readCloudItemGroupProjection,
  recordConfirmedCloudItemGroups,
  replayConfirmedCloudItemGroups,
  type ConfirmedCloudItemGroupMutation,
} from '@/lib/remote-control/cloud-item-group-projection';
import {
  cloudItemGroupStateSchema,
  type CloudItemGroupState,
} from '@/lib/cloud/cloud-item-group-contract';
import {
  createElement,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import { unstable_batchedUpdates } from 'react-dom';
import {
  toModelCatalog,
  type ModelCatalog,
  type ModelLibraryAccess,
  type ProjectableCloudModelOption as CloudModelOption,
} from '@canopy/protocol/models';
import type { AiGatewayHarness } from '@canopy/protocol/ai-gateway-models';
import {
  encodeThinkingSetting,
  isThinkingSetting,
  type ThinkingUpdate,
} from '@canopy/protocol/thinking';
import { WORKSPACE_ROOT_REPO_ID } from '@canopy/protocol/ui-labels';
import {
  buildTryItCapabilityKey,
  isTryItCapabilityArray,
  normalizeTryItCapabilities,
} from '@canopy/protocol/try-it';
import {
  adoptGatewayDefinitionId,
  noteUntriedGatewayChatModels,
  releaseFailedGatewayRefetch,
  readModelLibraryAccessField,
  type CloudModelGatewayNotice,
} from '@/lib/cloud/model-catalog-projection';
import type {
  RemoteControlChatEventPayload,
  RemoteControlChatSendPayload,
  RemoteControlChatTabPluginSelections,
  RemoteControlQueuedMessage,
  SubmitBrowserRemoteControlCommandResponse,
} from '@canopy/protocol/remote-control/shell';
import {
  classifyCloudFileRootId,
  cloudSandboxWorkspacePath,
  isCloudSandboxFileRootId,
} from '@canopy/protocol/cloud-session';
import {
  buildCloudShellState,
  cloudChatLocalId,
  cloudExternalIdOf,
  cloudWorktreeLocalId,
  cloudWorktreeOwnerChatId,
  isCloudMultiRepoWorktree,
  isCloudRepositoryWorktree,
  patchShellStateWithChat,
  patchShellStateWithChatActivity,
  patchShellStateWithAnsweredModel,
  patchShellStateWithArchivedWorkspace,
  patchShellStateWithArchivedWorktree,
  patchShellStateWithClosedChat,
  patchShellStateWithChatCapabilities,
  patchShellStateWithChatFastMode,
  patchShellStateWithChatModel,
  patchShellStateWithChatModelSelectionMode,
  patchShellStateWithChatTitle,
  patchShellStateWithChatUsage,
  patchShellStateWithCompactedContext,
  patchShellStateWithModelCatalog,
  patchShellStateWithSentModel,
  patchShellStateWithWorkspace,
  patchShellStateWithWorktree,
  seedCloudPullRequestStatuses,
  withdrawShellStateModelCatalog,
  worktreeLocalIdOfChat,
  type CloudChatCatalogSource,
  toCloudChatLocalId,
} from '@/lib/cloud-client/cloud-snapshot';
import {
  CloudFileRequestError,
  createCloudCanopyClient,
  cloudFileRootsToRelist,
  listCloudFileRootsForShell,
  type CloudCanopyClient,
  type CloudTurnUsage,
} from '@/lib/canopy-client/cloud-canopy-client';
import {
  beginCloudTurnTiming,
  cloudSubmissionTiming,
  recordCloudTurnPhase,
  clearCloudTurnTiming,
} from '@/lib/cloud-client/cloud-turn-latency';
import { WEB_CLIENT_SURFACE_HEADERS } from '@/lib/cloud-client/client-surface';
import { CLOUD_ATTACHMENTS_MAX_PER_MESSAGE } from '@canopy/protocol/cloud-attachments';
import type {
  ConversationSendReceipt,
  ConversationSnapshot,
} from '@/lib/cloud/conversation-v2-wire';
import {
  cloudAttachmentReferenceAbsolutePath,
  resolveCloudAttachmentReferences,
} from '@/lib/cloud-client/attachment-reference';
import { projectCloudChatSnapshot } from '@/lib/remote-control/cloud-chat-snapshot';
import { isReadyCloudAttachment } from '@/lib/cloud-client/cloud-attachments';
import {
  emptyRemoteControlShellState,
  type RemoteControlFileRootEntity,
  type RemoteControlFileTreeNode,
  type RemoteControlSessionShellState,
  type RemoteControlSavedCopiesStatus,
} from '@/components/remote-control/remote-control-types';
import type { ServedShellState } from '@/components/remote-control/new-task-first-screen-controls';
import type { CloudModelCatalogOwner } from '@/lib/cloud-client/cloud-model-catalog-owner';
import {
  buildDeliverablesFallbackEntries,
  deliverableTreeChatsOf,
  fetchDeliverableTree,
  isSandboxNotAwakeCode,
  withSessionFolderTitles,
  type DeliverableTree,
} from '@/lib/cloud-client/deliverables-fallback';
import { fileTreeCacheKey } from '@/components/remote-control/remote-control-file-tree-helpers';
import {
  acknowledgeGuestTryItReceipt,
  peekGuestDraft,
  peekPendingGuestSend,
  type GuestDraftSnapshot,
} from '@/lib/guest-draft-store';
import {
  settleTryItContinuationReceipt,
  failTryItContinuationReceipt,
  ownsStagedTryItDraft,
  readTryItContinuation,
  retireTryItContinuationReceipt,
} from '@/lib/try-it/try-it-continuation-store';
import type { CoreMessage } from '@/lib/agentic-core/types';
import {
  parseCoreMessage,
  readWireTaskId,
  parseWireFrame,
  type CloudCoreToolActivity,
  type CloudAgentTaskError,
} from '@/lib/cloud/core-wire';
import {
  createMapperState,
  mapCoreFrame,
  projectMapperAgentTasks,
  seedProvisionalTools,
  type MapperState,
} from '@/lib/cloud/core-event-mapper';
import { viewToRemoteControlChatMessage } from '@/lib/canopy-client/remote-control-chat-validation';
import type {
  ConversationHostBindingResource,
  ConversationHostSideEffect,
  ConversationPresentationView,
} from '@/lib/cloud-client/conversation-host-binding';
import {
  conversationDiscoveryScope,
  knownConversationProtocol,
  trackConversationDiscovery,
} from '@/lib/cloud-client/conversation-discovery-record';
import {
  CloudConversationBindings,
  type CloudConversationBindingDescriptor,
} from './cloud-conversation-bindings';
import {
  createConversationV2FailureTracker,
  deliveryFailureNotice,
  holdsConversationBinding,
} from '@/lib/cloud-client/session-v2/send-failure-notices';
import { reportQueueCommandFailure } from './queue-read-notice';
import {
  conversationV2SendRefusals,
  isRecoveredAttempt,
} from '@/lib/cloud-client/session-v2/send-refusals';
import { composerRefusalNotice } from '@canopy/ui-app/composer-recovery';
import { EDIT_HOLD_LOST_NOTICE } from '@/lib/cloud-client/session-v2/edit-hold-client';
import {
  createConversationV2ExecutionInterrupt,
  createConversationV2QueueCommands,
  executionStateOfView,
  projectConversationV2QueuedMessages,
  queueCommandStateOf,
  type ConversationV2QueueCommands,
} from './conversation-v2-host-commands';
import type {
  CloudChatBootstrap,
  CloudChatCompaction,
  CloudChatHarnessWarning,
  CloudChatSummary,
  CloudWorkspaceSummary,
} from '@/lib/cloud/cloud-service';
import type {
  ListSharedContainerRecipientsResponse,
  ListSharedContainersResponse,
  SearchSharedContainerMembersResponse,
  SharedContainerSummary,
} from '@canopy/protocol/shared-containers';
import { isSharedContainerCapabilitySet } from '@canopy/protocol/shared-containers';
import { projectCloudWorktreeStreaming } from './chat-shell-state';
import {
  buildCloudChatDebugInfo,
  type CloudChatDebugActivity,
  type CloudChatDebugClientInfo,
  type CloudChatDebugInfo,
} from './cloud-chat-debug-info';
import {
  BrowserCloudChatLease,
  BrowserCloudFollowUpQueue,
  type BrowserCloudQueueDrain,
  type BrowserCloudQueueEntry,
} from './browserCloudFollowUpQueue';
import {
  overlayQueuedCreditHolds,
  type QueuedCreditHold,
} from './queued-credit-hold';
import {
  forgetHeldFollowUp,
  listHeldFollowUps,
  saveHeldFollowUp,
} from './held-follow-up-store';
import { fetchBackendUrl } from '@/lib/backend-api/base';
import { clientLoggerFor } from '@/lib/client-logger';
import {
  clearSendFundingMemo,
  ownKeyResetDayLabel,
  ownSourcesCanFundOf,
  readSendFunding,
} from '@/lib/cloud-client/send-funding';
import { takeSendFundingGateVerdict } from '@/lib/cloud/send-funding-verdicts';
import { recordPaidSendAction } from '@/lib/paid-send-telemetry';
import { cloudBackgroundWorkStore } from '@/lib/cloud-client/agent-tasks/cloud-background-work-store';
import { keptSettingsWarningOf } from '@/lib/cloud/kept-settings-warnings-wire';
import {
  cloudAgentTaskStore,
  toolActivityAgentTasks,
} from '@/lib/cloud-client/agent-tasks/cloud-agent-task-store';
import { useCloudBackgroundTaskCounts } from '@/lib/cloud-client/agent-tasks/use-cloud-background-tasks';
import { cloudWakeStore } from '@/lib/cloud-client/agent-tasks/cloud-wake-store';
import { cloudInteractionStore } from '@/lib/cloud-client/cloud-interaction-store';
import { cloudAgentTaskReconciler } from '@/lib/cloud-client/agent-tasks/cloud-agent-task-reconciler';
import { createBackgroundTranscriptCoalescer } from './background-transcript-coalescer';
import {
  awaitListedRevision,
  settleListingWaiters,
  type ListingWaiter,
} from './listing-waiters';
import type { ChatRouteSharedChat } from '@/lib/chat-route';
import { useCloudSubagentStoreAccountScope } from '@/lib/cloud-client/agent-tasks/use-cloud-subagent-data';

export const INSUFFICIENT_CREDITS_MESSAGE =
  "You're out of credits. Choose a provider to keep chatting with cloud agents.";
const INSUFFICIENT_CREDITS_CODE = 'INSUFFICIENT_CREDITS';

export interface CloudCreditRecoveryNotice {
  readonly organizationId?: string;
  readonly chatId: string;
  readonly surface: 'chat' | 'new-task';
  readonly origin: 'composer' | 'queue' | 'create';
  readonly guestDraft?: GuestDraftSnapshot;
  readonly canPurchase: boolean;
  readonly ownKeyLimit?: { readonly resetsAt: string | null };
  readonly ownSourcesCanFund?: boolean;
}

interface QueuedCreditHoldState extends QueuedCreditHold {
  readonly revision: number;
}

const FIRST_SEND_PENDING_MAX_MS = 20_000;

const creditHoldLogger = clientLoggerFor('cloud-credit-hold');

class InsufficientCreditsSendError extends Error {
  constructor() {
    super(INSUFFICIENT_CREDITS_MESSAGE);
    this.name = 'InsufficientCreditsSendError';
  }
}

function isInsufficientCreditsRefusal(
  error: unknown,
): error is CloudRequestError {
  return (
    error instanceof CloudRequestError &&
    error.code === INSUFFICIENT_CREDITS_CODE
  );
}

const MODEL_POLICY_BLOCKED_CODE = 'model_policy_blocked';
const TERMINAL_CHAT_STATE_CHANGED_CODE = 'terminal_chat_state_changed';
const CLOUD_CHAT_LIVENESS_UNKNOWN_MESSAGE =
  "Couldn't confirm whether this chat is ready. Your queued message is still waiting.";
const CLOUD_CHAT_CONTINUE_FAILED_MESSAGE =
  "Couldn't continue this chat. Try again.";

export const MODEL_POLICY_BLOCKED_MESSAGE =
  'Your organization has blocked this model. Pick a different model to continue.';

const CLOUD_REORDER_UNSUPPORTED = 'Cloud tasks cannot be reordered yet.';
const CLOUD_CANCEL_FAILED = 'The cloud agent could not be stopped.';
const CLOUD_STOP_STALE =
  'The active turn changed before it could be stopped. Try again.';
export const CLOUD_ARCHIVE_FAILED =
  "Couldn't archive the cloud session. Try again.";
export const CLOUD_TASK_PROJECT_ARCHIVED =
  "Couldn't start the task. Its project was archived.";
export const CLOUD_CHAT_LEASE_CONFLICT_MESSAGE =
  'This cloud chat is active in another browser tab. Return to that tab or wait for its turn to finish.';
const CLOUD_CHAT_LEASE_TTL_MS = 15_000;
const CLOUD_CHAT_LEASE_REFRESH_MS = 5_000;
const CLOUD_CHAT_LEASE_OWNER_KEY = 'canopy.cloud-chat-lease-owner.v1';
const CLOUD_FORCE_TERMINAL_TIMEOUT_MS = 15_000;
const WORKTREE_CREATE_REQUEST_TIMEOUT_MS = 25_000;
const WORKTREE_CREATE_CONFIRM_TIMEOUT_MS = 4_000;
const CONVERSATION_CONNECT_WAIT_MS = 60_000;
const CLOUD_FORCE_TERMINAL_TIMEOUT_MESSAGE =
  'The cloud agent did not stop in time. Try again.';
interface FileLoadGeneration {
  readonly cacheKey: string;
  readonly isCurrentGeneration: () => boolean;
}

const CLOUD_MODEL_RECONCILE_FAILED =
  'The chat model could not be reconciled. Reload and try again.';
const CROSS_HARNESS_MODEL_ERROR =
  'This chat cannot switch to a model on another harness.';
const CLOUD_HIDE_UNSUPPORTED = 'Cloud tasks cannot be hidden yet.';

const CLOUD_BASE_BRANCH_UNSUPPORTED = "Cloud tasks don't track a base branch.";

const BACKGROUND_READ_DELAYS_MS: readonly number[] = [
  0, 1_000, 2_000, 4_000, 8_000, 15_000, 30_000, 30_000,
];

const WORKTREE_CREATION_RETRY_BASE_MS = 2_000;
const WORKTREE_CREATION_RETRY_MAX_MS = 15_000;
const WORKTREE_CREATION_RETRY_LIMIT_MS = 180_000;
const WORKTREE_CREATION_STATUS_TIMEOUT_MS = 10_000;
const WORKTREE_CREATION_FOLLOW_LIMIT_MS = 41 * 60_000;
const STARTED_CHAT_BINDING_ATTEMPTS = 3;
const CONVERSATION_BINDING_CLOSED_MESSAGE = 'The conversation was closed.';
class ConversationBindingClosedError extends Error {
  constructor() {
    super(CONVERSATION_BINDING_CLOSED_MESSAGE);
    this.name = 'ConversationBindingClosedError';
  }
}

const CLOUD_WORKTREE_CREATION_STALLED_MESSAGE =
  'Setup is taking longer than expected. Reload to check this worktree before trying again.';

const CLOUD_WORKTREE_CREATION_FAILED_MESSAGE =
  "Couldn't finish setting up this worktree. Try again.";

const CLOUD_WORKTREE_CREATION_KEY_MISSING_MESSAGE =
  'Check the API key for this model, then try again.';

const CLOUD_WORKTREE_FIRST_CHAT_UNAVAILABLE_MESSAGE =
  "Couldn't start a chat in this worktree. Try again.";

const REBUILD_GATE_TIMEOUT_MS = 8_000;

const EMPTY_CLOUD_SHELL_STATE = emptyRemoteControlShellState('active');

interface CloudModelCatalogScope {
  readonly workspaceId?: string;
  readonly organizationId?: string;
}

interface CloudModelCatalogData {
  readonly catalogWorkspaceId?: string;
  readonly catalogOrganizationId?: string;
  readonly models: readonly CloudModelOption[];
  readonly modelHarnesses: Readonly<Record<string, AiGatewayHarness>>;
  readonly defaultModelId: string | null;
  readonly defaultModelBlocked: boolean;
  readonly defaultModelFallbackId?: string;
  readonly modelLibrary?: ModelLibraryAccess;
  readonly modelGatewayNotice?: CloudModelGatewayNotice;
}

function modelCatalogDataOf(
  shell: CloudModelCatalogData,
): CloudModelCatalogData {
  return {
    ...(shell.catalogWorkspaceId === undefined
      ? {}
      : { catalogWorkspaceId: shell.catalogWorkspaceId }),
    ...(shell.catalogOrganizationId === undefined
      ? {}
      : { catalogOrganizationId: shell.catalogOrganizationId }),
    models: shell.models,
    modelHarnesses: shell.modelHarnesses,
    defaultModelId: shell.defaultModelId,
    defaultModelBlocked: shell.defaultModelBlocked,
    ...(shell.defaultModelFallbackId === undefined
      ? {}
      : { defaultModelFallbackId: shell.defaultModelFallbackId }),
    ...(shell.modelLibrary === undefined
      ? {}
      : { modelLibrary: shell.modelLibrary }),
    ...(shell.modelGatewayNotice === undefined
      ? {}
      : { modelGatewayNotice: shell.modelGatewayNotice }),
  };
}

function isCatalogForScope(
  catalog: CloudModelCatalogData,
  scope: CloudModelCatalogScope,
): boolean {
  return (
    catalog.catalogWorkspaceId === scope.workspaceId &&
    catalog.catalogOrganizationId === scope.organizationId
  );
}

interface BootstrapShellData extends CloudModelCatalogData {
  readonly hasRetainedItems: boolean;
  readonly retainedEvidenceUnavailable: boolean;
  readonly cloudChatSharingEnabled: boolean;
  readonly ownerSharedChatsById: Readonly<
    Record<string, OwnerSharedChatSummary>
  >;
  readonly workspaces: readonly CloudWorkspaceSummary[];
  readonly realtimeCursor: number | null;
  readonly realtimeStream: boolean;
}

interface BootstrapTranscriptData {
  readonly activeTurnIdsByChat?: Readonly<Record<string, string>>;
  readonly messagesByChat: Record<string, readonly CoreMessage[]>;
  readonly v2ChatsByExternalId: Readonly<Record<string, true>>;
  readonly executionHarnessBindingsByChat: Readonly<
    Record<string, AnsweredHarnessBinding>
  >;
  readonly toolActivityByChat: Record<string, readonly CloudCoreToolActivity[]>;
  readonly harnessWarningsByChat: Record<
    string,
    readonly CloudChatHarnessWarning[]
  >;
  readonly compactionsByChat: Record<string, readonly CloudChatCompaction[]>;
  readonly taskMessagesByChat: Record<string, readonly CoreMessage[]>;
  readonly taskErrorsByChat: Record<string, readonly CloudAgentTaskError[]>;
  readonly terminalSessionsByChat: Readonly<Record<string, TerminalCloudChat>>;
  readonly degradedBootstrapByChat: Readonly<Record<string, true>>;
  readonly unreadByChat: Readonly<Record<string, true>>;
}

interface BootstrapData extends BootstrapShellData, BootstrapTranscriptData {}

const EMPTY_BOOTSTRAP_TRANSCRIPTS: BootstrapTranscriptData = {
  messagesByChat: {},
  v2ChatsByExternalId: {},
  executionHarnessBindingsByChat: {},
  toolActivityByChat: {},
  harnessWarningsByChat: {},
  compactionsByChat: {},
  taskMessagesByChat: {},
  taskErrorsByChat: {},
  terminalSessionsByChat: {},
  degradedBootstrapByChat: {},
  unreadByChat: {},
};

function mergeBootstrapTranscriptProgress(
  previous: BootstrapData | null,
  progress: BootstrapData,
): BootstrapData {
  if (previous === null) return progress;
  const settledExternalIds = Object.keys(progress.messagesByChat);
  const replaceSettled = <T>(
    prior: Readonly<Record<string, T>>,
    next: Readonly<Record<string, T>>,
  ): Record<string, T> => {
    const merged = { ...prior };
    for (const chatExternalId of settledExternalIds) {
      delete merged[chatExternalId];
    }
    return Object.assign(merged, next);
  };
  const terminalSessionsByChat = { ...previous.terminalSessionsByChat };
  for (const chatExternalId of settledExternalIds) {
    if (progress.degradedBootstrapByChat[chatExternalId] !== true) {
      delete terminalSessionsByChat[chatExternalId];
    }
  }
  Object.assign(terminalSessionsByChat, progress.terminalSessionsByChat);
  return {
    ...progress,
    v2ChatsByExternalId: replaceSettled(
      previous.v2ChatsByExternalId,
      progress.v2ChatsByExternalId,
    ),
    messagesByChat: replaceSettled(
      previous.messagesByChat,
      progress.messagesByChat,
    ),
    executionHarnessBindingsByChat: replaceSettled(
      previous.executionHarnessBindingsByChat,
      progress.executionHarnessBindingsByChat,
    ),
    toolActivityByChat: replaceSettled(
      previous.toolActivityByChat,
      progress.toolActivityByChat,
    ),
    harnessWarningsByChat: replaceSettled(
      previous.harnessWarningsByChat,
      progress.harnessWarningsByChat,
    ),
    compactionsByChat: replaceSettled(
      previous.compactionsByChat,
      progress.compactionsByChat,
    ),
    taskErrorsByChat: replaceSettled(
      previous.taskErrorsByChat,
      progress.taskErrorsByChat,
    ),
    taskMessagesByChat: replaceSettled(
      previous.taskMessagesByChat,
      progress.taskMessagesByChat,
    ),
    terminalSessionsByChat,
    degradedBootstrapByChat: replaceSettled(
      previous.degradedBootstrapByChat,
      progress.degradedBootstrapByChat,
    ),
    unreadByChat: replaceSettled(previous.unreadByChat, progress.unreadByChat),
  };
}

export interface TerminalCloudChat {
  readonly status: string;
  readonly sourceAgentSessionId: string;
  readonly workspaceExternalId: string;
}

type TerminalStatusRefresh =
  | { readonly kind: 'live' }
  | { readonly kind: 'terminal'; readonly terminal: TerminalCloudChat }
  | { readonly kind: 'unknown' }
  | { readonly kind: 'stale' };

export interface CloudForkTarget {
  readonly workspaceLocalId: string;
  readonly worktreeLocalId: string;
  readonly chatId: string;
}

interface CloudStreamingActivity {
  readonly optimisticPendingChatIds: readonly string[];
  readonly liveMessages: ReadonlyMap<string, RemoteControlChatEventPayload>;
}

interface AnsweredHarnessBinding {
  readonly modelDefinitionId: string;
  readonly harness: AiGatewayHarness;
}

interface ConfirmedModelMutation {
  readonly revision: number;
  readonly modelDefinitionId: string | null;
  readonly thinkingLevel: string | null;
  readonly answeredModelDefinitionId?: string;
  readonly answeredHarness?: AiGatewayHarness;
}

type ConfirmedUsageMutation =
  | {
      readonly revision: number;
      readonly chatId: string;
      readonly kind: 'turn';
      readonly turn: CloudTurnUsage;
    }
  | {
      readonly revision: number;
      readonly chatId: string;
      readonly kind: 'compacted';
      readonly contextTokens: number;
    };

type ConfirmedShellEntityMutation =
  | ConfirmedCloudItemGroupMutation
  | {
      readonly revision: number;
      readonly kind: 'workspace';
      readonly workspace: CloudWorkspaceSummary;
    }
  | {
      readonly revision: number;
      readonly kind: 'chat';
      readonly workspaceExternalId: string;
      readonly chat: CloudChatSummary;
    }
  | {
      readonly revision: number;
      readonly kind: 'worktree';
      readonly worktree: CloudWorktreeSummaryDto;
    }
  | ArchiveTombstone;

function isArchiveTombstone(
  mutation: ConfirmedShellEntityMutation,
): mutation is ArchiveTombstone {
  return (
    mutation.kind === 'closed-chat' ||
    mutation.kind === 'archived-worktree' ||
    mutation.kind === 'archived-workspace'
  );
}

type ArchiveTombstone = ArchiveTarget & { readonly revision: number };

type ArchiveTarget =
  | { readonly kind: 'closed-chat'; readonly chatId: string }
  | {
      readonly kind: 'archived-worktree';
      readonly worktreeLocalId: string;
      readonly mode: 'archive' | 'delete';
    }
  | {
      readonly kind: 'archived-workspace';
      readonly workspaceLocalId: string;
      readonly mode: 'archive' | 'delete';
    };

interface RetiredChat {
  readonly chatId: string;
  readonly drainArmed: boolean;
  readonly titleUpgrade?: {
    readonly expectedTitle: string;
    readonly collecting: boolean;
  };
}

interface ChatRetirement {
  readonly generation: number;
  readonly retired: boolean;
}

interface ChatPlacement {
  readonly workspaceLocalId: string;
  readonly worktreeLocalId?: string;
}

interface ChatCreate {
  readonly placement: ChatPlacement;
  readonly release: () => void;
}

const CLOUD_TASK_CREATE_FAILED_MESSAGE =
  'Unable to create the task. Try again.';

const UNANSWERED_WORKTREE_LABEL = 'New worktree';
const FIRST_MESSAGE_WITHDRAW_RETRY_MS = 250;

function unansweredWorktreeRow(
  workspaceExternalId: string,
  worktreeExternalId: string,
  revision: number,
  firstMessage: CloudWorktreeFirstMessageDto,
): CloudWorktreeSummaryDto {
  return {
    externalId: worktreeExternalId,
    workspaceId: workspaceExternalId,
    label: UNANSWERED_WORKTREE_LABEL,
    hidden: false,
    state: 'CREATING',
    stateError: null,
    firstMessage,
    lifecycle: 'active',
    lifecycleRevision: 0,
    revision,
    createdAtMs: Date.now(),
    lastActivityAtMs: null,
    archivedAtMs: null,
    expiresAtMs: null,
    coreSandboxId: null,
    sandboxRevision: 0,
    repositories: [],
    archive: null,
    recovery: null,
  };
}

function payloadFirstMessageText(
  payload: Readonly<Record<string, unknown>>,
): string | null {
  const { firstMessage } = payload;
  return isRecord(firstMessage) &&
    typeof firstMessage.text === 'string' &&
    firstMessage.text.trim() !== ''
    ? firstMessage.text
    : null;
}

function isPendingFirstMessage(
  message: CloudWorktreeSummaryDto['firstMessage'],
): boolean {
  return message?.status === 'held' || message?.status === 'sending';
}

function readFirstMessageWithdrawal(value: unknown): {
  readonly text: string | null;
  readonly worktree: CloudWorktreeSummaryDto | null;
} | null {
  if (
    !isRecord(value) ||
    value.withdrawn !== true ||
    (value.text !== null && typeof value.text !== 'string')
  ) {
    return null;
  }
  return { text: value.text, worktree: readWorktreeSummary(value.worktree) };
}

interface PendingWorktreeCreation {
  retryKey: string;
  readonly chatExternalId: string | undefined;
  readonly commandIds: Set<string>;
  readonly controller: AbortController;
  readonly chat: Promise<string>;
  readonly settle: (
    outcome: { readonly chatId: string } | { readonly error: Error },
  ) => void;
  readonly create: ChatCreate;
}

interface ActiveArchive {
  readonly target: ArchiveTarget;
  readonly retired: RetiredChat[];
  confirmed: boolean;
  readonly overlappingCreates: Set<ChatCreate>;
  readonly outcome: Promise<'confirmed' | 'refused'>;
}

type ChatAdoption =
  | { readonly kind: 'adopted' }
  | {
      readonly kind: 'retired';
      readonly outcome: Promise<'confirmed' | 'refused'>;
    };

function archiveCovers(
  target: ArchiveTarget,
  placement: ChatPlacement,
): boolean {
  if (target.kind === 'closed-chat') return false;
  return target.kind === 'archived-worktree'
    ? placement.worktreeLocalId === target.worktreeLocalId
    : placement.workspaceLocalId === target.workspaceLocalId;
}

function archiveTombstoneKey(target: ArchiveTarget): string {
  if (target.kind === 'closed-chat') return `close:chat:${target.chatId}`;
  return target.kind === 'archived-worktree'
    ? `archive:worktree:${target.worktreeLocalId}`
    : `archive:workspace:${target.workspaceLocalId}`;
}

function applyArchiveTombstone(
  state: RemoteControlSessionShellState,
  target: ArchiveTarget,
  catalog: ModelCatalog,
): RemoteControlSessionShellState {
  if (target.kind === 'closed-chat')
    return patchShellStateWithClosedChat(state, target.chatId, catalog);
  return target.kind === 'archived-worktree'
    ? patchShellStateWithArchivedWorktree(
        state,
        target.worktreeLocalId,
        catalog,
      )
    : patchShellStateWithArchivedWorkspace(state, target.workspaceLocalId);
}

interface CloudCapabilityState {
  readonly capabilityBundles?: {
    readonly activeBundle?: { readonly digest: string };
    readonly pendingBundle?: { readonly digest: string };
  };
  readonly capabilityBundleStateVersion?: number;
  readonly capabilitySelections?: RemoteControlChatTabPluginSelections;
  readonly inheritedCapabilitySelections?: RemoteControlChatTabPluginSelections;
  readonly capabilityDefaultsRevision?: string;
  readonly warnings?: string[];
  readonly capabilityUnavailable?: unknown;
  readonly capabilityPruned?: unknown;
}

export interface CloudModelRoutingNotice {
  readonly chatId: string;
  readonly message: string;
}

type CloudCapabilitiesResponse = CloudCapabilityState;

export interface CloudCommandRequest {
  readonly type: string;
  readonly target?: Record<string, string | undefined>;
  readonly payload: unknown;
}

export interface CloudRepositoryWorkspaceRef {
  readonly localId: string;
  readonly ownerOrganizationId: string | null;
  readonly fullName: string;
  readonly providerRepoId: string | null;
  readonly ready: boolean;
  readonly composition: {
    readonly temporary: boolean;
    readonly repositoryNames: readonly string[];
  } | null;
}

export interface CloudWorkspaces {
  readonly subscribeChatAttention: (
    listener: (signal: CloudAttentionRealtimeSignal) => void,
  ) => () => void;
  readonly purgeTerminalHistory: (
    items: readonly {
      kind: 'chat' | 'workspace' | 'worktree';
      externalId: string;
    }[],
  ) => Promise<void>;
  readonly bindings: ReactNode;
  readonly cloudChatSharingEnabled: boolean;
  readonly sharedChatsById: Readonly<
    Record<
      string,
      {
        readonly containerId: string;
        readonly owner: { readonly name: string; readonly image?: string };
        readonly workspace?: { readonly id: string; readonly name: string };
        readonly sharedSince?: string | null;
        readonly actor?: ConversationSnapshot['actor'];
      }
    >
  >;
  readonly sharedWorkspaceIds: readonly string[];
  readonly executionUnavailableWorkspaceIds: readonly string[];
  readonly worktreeCreationUnavailableWorkspaceIds: readonly string[];
  readonly repositoryWorkspaces: readonly CloudRepositoryWorkspaceRef[];
  readonly createRepositoryWorkspace: (
    payload: CloudWorkspaceCreateCommandPayload,
  ) => Promise<CloudWorkspaceCreateOutcome>;
  readonly abandonRepositoryCreate: () => void;
  readonly ownerSharedChatsById: Readonly<
    Record<string, OwnerSharedChatSummary>
  >;
  readonly isViewerAuthoredRequest: (clientRequestId: string) => boolean;
  readonly v2ChatIds: readonly string[];
  readonly sharedChatScopes: Readonly<
    Record<
      string,
      { readonly workspaceId: string; readonly worktreeId: string }
    >
  >;
  readonly v1ChatIds: readonly string[];
  readonly lostSharedChatIds: readonly string[];
  readonly lostSharedChatContainers: Readonly<Record<string, string | null>>;
  readonly worktreeAttention: Readonly<Record<string, CloudWorktreeAttention>>;
  readonly projectArchiveBlock: CloudProjectArchiveBlock | null;
  readonly worktreeLifecycle: CloudWorktreeLifecycleActions;
  readonly retryHeldFirstMessage: (
    worktreeLocalId: string,
    chatExternalId: string,
  ) => Promise<void>;
  readonly readWorktreeDto: (
    worktreeLocalId: string,
  ) => CloudWorktreeSummaryDto | undefined;
  readonly applyWorktreeDto: (worktree: CloudWorktreeSummaryDto) => void;
  readonly retentionByWorkspace: Readonly<
    Record<string, { retainedChatCount: number; deletionRetentionDays: number }>
  >;
  readonly captureDebugInfo: (
    workspaceLocalId: string,
    worktreeLocalId: string,
    chatId?: string,
    clientInfo?: CloudChatDebugClientInfo,
  ) => CloudChatDebugInfo | null;
  readonly hasRetainedItems: boolean;
  readonly retainedEvidenceUnavailable: boolean;
  readonly shellState: RemoteControlSessionShellState | null;
  readonly webCoreOffline: boolean;
  readonly webCoreReading: boolean;
  readonly webCoreListed: boolean;
  readonly clientShellLoaded: boolean;
  readonly firstScreenShellState: (
    peek: (path: string) => FirstScreenRead | undefined,
  ) => ServedShellState | null;
  readonly modelCatalogOwner: CloudModelCatalogOwner | null;
  readonly modelLibrary: ModelLibraryAccess | undefined;
  readonly modelGatewayNotice: CloudModelGatewayNotice | undefined;
  readonly refreshModelLibrary: () => Promise<ModelLibraryAccess | undefined>;
  readonly client: CloudCanopyClient | null;
  readonly error: string | null;
  readonly sendError: string | null;
  readonly clearSendError: () => void;
  readonly modelRoutingNotice: CloudModelRoutingNotice | null;
  readonly clearModelRoutingNotice: () => void;
  readonly capabilityPruneNotice: CloudCapabilityPruneNotice | null;
  readonly clearCapabilityPruneNotice: () => void;
  readonly creditRecovery: CloudCreditRecoveryNotice | null;
  readonly dismissCreditRecovery: () => void;
  readonly recheckCreditRecovery: () => void;
  readonly releaseCreditHold: (chatId: string, modelId: string) => void;
  readonly retargetCreditRecovery: (commandId: string, chatId: string) => void;
  readonly reload: () => void;
  readonly ensureWorkspaceListed: (
    workspaceLocalId: string,
  ) => Promise<boolean>;
  readonly refreshWorktreeChanges: (
    worktreeLocalId: string,
    chatLocalId?: string,
  ) => Promise<void>;
  readonly terminalChatsById: Readonly<Record<string, TerminalCloudChat>>;
  readonly transcriptPendingChatIds: readonly string[];
  readonly transcriptEpochByChat: Readonly<Record<string, number>>;
  readonly snapshotMessagesAuthoritativeByChat: Readonly<
    Record<string, boolean>
  >;
  readonly conversationLoadErrorByChat: Readonly<Record<string, string>>;
  readonly retryConversation: (chatId: string) => void;
  readonly olderPageErrorByChat: Readonly<
    Record<string, { readonly message: string; readonly retryable: boolean }>
  >;
  readonly retryOlderPage: (chatId: string) => void;
  readonly dismissOlderPageError: (chatId: string) => void;
  readonly continuingChatIds: readonly string[];
  readonly continueTerminalChat: (chatId: string) => Promise<void>;
  readonly forkPendingChatIds: readonly string[];
  readonly forkTerminalChat: (chatId: string) => Promise<CloudForkTarget>;
  readonly sendCommand: (
    request: CloudCommandRequest,
  ) => Promise<SubmitBrowserRemoteControlCommandResponse>;
}

export interface OwnerSharedChatSummary {
  readonly containerId: string;
  readonly organizationId: string;
  readonly hasRecipients: boolean;
  readonly recipientCount: number;
  readonly recipientCountExact: boolean;
}

interface BoundConversation {
  readonly resource: ConversationHostBindingResource;
  readonly interrupt: ReturnType<typeof createConversationV2ExecutionInterrupt>;
  readonly queue: ConversationV2QueueCommands;
  view: ConversationPresentationView;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

interface PayloadThinkingUpdate {
  readonly present: boolean;
  readonly value: ThinkingUpdate | undefined;
}

function payloadThinkingUpdate(
  payload: Readonly<Record<string, unknown>>,
): PayloadThinkingUpdate {
  const modelConfig = payload.modelConfig;
  if (
    !isRecord(modelConfig) ||
    !Object.prototype.hasOwnProperty.call(modelConfig, 'thinkingLevel')
  ) {
    return { present: false, value: undefined };
  }
  const setting = modelConfig.thinkingLevel;
  return isThinkingSetting(setting)
    ? { present: true, value: encodeThinkingSetting(setting) }
    : { present: false, value: undefined };
}

function payloadFastMode(
  payload: Readonly<Record<string, unknown>>,
): boolean | undefined {
  const modelConfig = payload.modelConfig;
  if (!isRecord(modelConfig)) return undefined;
  return typeof modelConfig.fastMode === 'boolean'
    ? modelConfig.fastMode
    : undefined;
}

function cloudAttachmentSourceSessionId(source: string): string | null {
  try {
    const segments = new URL(source).pathname.split('/').filter(Boolean);
    const attachmentsIndex = segments.lastIndexOf('attachments');
    if (attachmentsIndex < 1) return null;
    return decodeURIComponent(segments[attachmentsIndex - 1] ?? '');
  } catch {
    return null;
  }
}

const CLOUD_FORK_FAILED_MESSAGE = "Couldn't fork this chat. Try again.";

export function offersCloudFork(
  cloud: {
    readonly sharedChatsById: Readonly<Record<string, unknown>>;
    readonly v1ChatIds: readonly string[];
    readonly shellState: {
      readonly chatSummaries: readonly { readonly chatId: string }[];
    } | null;
  },
  chatId: string,
): boolean {
  const external = cloudExternalIdOf(chatId);
  return (
    !cloud.sharedChatsById[chatId] &&
    !cloud.v1ChatIds.some((id) => cloudExternalIdOf(id) === external) &&
    cloud.shellState?.chatSummaries.some(
      (summary) => cloudExternalIdOf(summary.chatId) === external,
    ) === true
  );
}

export function cloudForkFailureMessage(failure: unknown): string {
  return failure instanceof CloudRequestError &&
    failure.code === TERMINAL_CHAT_STATE_CHANGED_CODE
    ? failure.message
    : CLOUD_FORK_FAILED_MESSAGE;
}

async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetchBackendUrl(url, {
    cache: 'no-store',
    ...init,
  });
  if (!response.ok) {
    throw await cloudRequestErrorFromResponse(response);
  }
  const data: T = await response.json();
  return data;
}

interface JsonAnswer<T> {
  readonly body: T;
  readonly retryAfterSeconds: number | null;
}

async function fetchJsonAnswer<T>(
  url: string,
  init?: RequestInit,
): Promise<JsonAnswer<T>> {
  const response = await fetchBackendUrl(url, {
    cache: 'no-store',
    ...init,
  });
  if (!response.ok) throw await cloudRequestErrorFromResponse(response);
  const body: T = await response.json();
  return { body, retryAfterSeconds: readRetryAfterSeconds(response.headers) };
}

const PROVISIONING_ATTEMPTS = 3;
const WORKSPACE_PROVISIONING_ATTEMPTS = 10;
const FOREGROUND_PROVISIONING_ATTEMPTS = 2;

type ProvisioningCaller =
  | 'background'
  | 'foreground'
  | 'background-workspace-sandbox';

const PROVISIONING_ATTEMPTS_BY_CALLER: Readonly<
  Record<ProvisioningCaller, number>
> = {
  background: PROVISIONING_ATTEMPTS,
  foreground: FOREGROUND_PROVISIONING_ATTEMPTS,
  'background-workspace-sandbox': WORKSPACE_PROVISIONING_ATTEMPTS,
};
const PROVISIONING_FALLBACK_DELAY_MS = 2000;

const RETRYABLE_PROVISIONING_CODES: readonly string[] = [
  'CLOUD_ACCOUNT_PROVISIONING',
  'CLOUD_WORKSPACE_PROVISIONING',
];

function isProvisioningError(error: unknown): error is CloudRequestError {
  return (
    error instanceof CloudRequestError &&
    error.code !== null &&
    RETRYABLE_PROVISIONING_CODES.includes(error.code)
  );
}

async function fetchJsonWhileProvisioning<T>(
  url: string,
  caller: ProvisioningCaller,
  init?: RequestInit,
): Promise<T> {
  return retryWhileProvisioning(
    () => fetchJson<T>(url, init),
    caller,
    init?.signal ?? null,
  );
}

async function retryWhileProvisioning<R>(
  attempt: () => Promise<R>,
  caller: ProvisioningCaller,
  signal: AbortSignal | null,
): Promise<R> {
  const attempts = PROVISIONING_ATTEMPTS_BY_CALLER[caller];
  for (let remaining = attempts - 1; ; remaining -= 1) {
    try {
      return await attempt();
    } catch (error) {
      if (remaining <= 0 || !isProvisioningError(error)) throw error;
      if (signal?.aborted === true) throw error;
      const retryAfterSeconds = error.retryAfterSeconds;
      const delayMs =
        retryAfterSeconds === null
          ? PROVISIONING_FALLBACK_DELAY_MS
          : retryAfterSeconds * 1000;
      const aborted = await new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => {
          signal?.removeEventListener('abort', onAbort);
          resolve(false);
        }, delayMs);
        function onAbort(): void {
          clearTimeout(timer);
          resolve(true);
        }
        signal?.addEventListener('abort', onAbort, { once: true });
      });
      if (aborted) throw error;
    }
  }
}

function latestAnsweredModelDefinitionId(
  messages: readonly CoreMessage[],
): string | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message.role === 'ASSISTANT' && message.model?.id) {
      return message.model.id;
    }
  }
  return undefined;
}

interface CloudModelCatalogResponseBody {
  models: readonly CloudModelOption[];
  modelHarnesses?: Readonly<Record<string, AiGatewayHarness>>;
  defaultModelId?: string | null;
  defaultModelBlocked?: boolean;
  defaultModelFallbackId?: string;
  modelLibrary?: unknown;
  modelGatewayNotice?: unknown;
}

function readModelGatewayNotice(
  value: unknown,
): CloudModelGatewayNotice | undefined {
  if (
    typeof value !== 'object' ||
    value === null ||
    !('title' in value) ||
    !('message' in value)
  )
    return undefined;
  const { title, message } = value;
  if (typeof title !== 'string' || typeof message !== 'string')
    return undefined;
  const href = 'href' in value ? value.href : undefined;
  const linkLabel = 'linkLabel' in value ? value.linkLabel : undefined;
  return typeof href === 'string' &&
    typeof linkLabel === 'string' &&
    href.startsWith('/') &&
    !href.startsWith('//')
    ? { title, message, href, linkLabel }
    : { title, message };
}

function modelCatalogDataFrom(
  scope: CloudModelCatalogScope,
  {
    models,
    modelHarnesses,
    defaultModelId,
    defaultModelBlocked,
    defaultModelFallbackId,
    modelLibrary,
    modelGatewayNotice,
  }: CloudModelCatalogResponseBody,
): CloudModelCatalogData {
  const access = readModelLibraryAccessField(modelLibrary);
  const notice = readModelGatewayNotice(modelGatewayNotice);
  return {
    ...(scope.workspaceId === undefined
      ? {}
      : { catalogWorkspaceId: scope.workspaceId }),
    ...(scope.organizationId === undefined
      ? {}
      : { catalogOrganizationId: scope.organizationId }),
    models,
    modelHarnesses: modelHarnesses ?? {},
    defaultModelId: defaultModelId ?? null,
    defaultModelBlocked: defaultModelBlocked === true,
    ...(models.some((model) => model.id === defaultModelFallbackId)
      ? { defaultModelFallbackId }
      : {}),
    ...(access === undefined ? {} : { modelLibrary: access }),
    ...(notice === undefined ? {} : { modelGatewayNotice: notice }),
  };
}

export type CloudModelLibraryRecovery = 'add_credits';

export interface CloudModelLibraryRefusal {
  readonly recovery: CloudModelLibraryRecovery;
  readonly chatId?: string;
  readonly modelId?: string;
}

const MODEL_LOCKED_CODE = 'model_locked';

export function modelLibraryRecoveryOf(
  error: unknown,
): CloudModelLibraryRecovery | null {
  if (!(error instanceof CloudRequestError)) return null;
  return error.status === 403 && error.code === MODEL_LOCKED_CODE
    ? 'add_credits'
    : null;
}

export async function fetchModelCatalog(
  scope: CloudModelCatalogScope,
  webCore: (() => Promise<WebCoreConnection>) | null = null,
): Promise<CloudModelCatalogData> {
  const connection = webCore === null ? null : await webCore();
  if (connection !== null) await webCoreOnlineOrEnded(connection);
  if (connection === null || !servesCloudModels(connection))
    return modelCatalogDataFrom(
      scope,
      await fetchJson<CloudModelCatalogResponseBody>(modelCatalogPath(scope)),
    );
  const body = await readModelCatalogOverWebCore(connection, scope);
  if (!isModelCatalogBody(body))
    throw new Error('The web core answered no model catalog.');
  return modelCatalogDataFrom(scope, body);
}

function policyFallbackModelIdOf(
  catalog: CloudModelCatalogData,
): string | undefined {
  return (
    catalog.defaultModelFallbackId ??
    (catalog.defaultModelBlocked ? catalog.models[0]?.id : undefined)
  );
}

interface HeldModelCatalogProjection {
  readonly offered: boolean;
  readonly catalog: ModelCatalog;
  readonly modelHarnesses: Readonly<Record<string, AiGatewayHarness>>;
  readonly policyFallbackModelId: string | undefined;
}

function heldModelCatalogProjectionOf(
  held: CloudModelCatalogData | null,
  scope: CloudModelCatalogScope,
): HeldModelCatalogProjection {
  if (held === null) {
    return {
      offered: false,
      catalog: [],
      modelHarnesses: {},
      policyFallbackModelId: undefined,
    };
  }
  const offered = isCatalogForScope(held, scope);
  return {
    offered,
    catalog: toModelCatalog(held.models, held.defaultModelId),
    modelHarnesses: held.modelHarnesses,
    policyFallbackModelId: offered ? policyFallbackModelIdOf(held) : undefined,
  };
}

interface RetainedEvidence {
  readonly workspaces: readonly unknown[];
  readonly chats: readonly unknown[];
  readonly unavailable: boolean;
}

const NO_RETAINED_EVIDENCE: RetainedEvidence = {
  workspaces: [],
  chats: [],
  unavailable: false,
};

const UNKNOWN_RETAINED_EVIDENCE: RetainedEvidence = {
  workspaces: [],
  chats: [],
  unavailable: true,
};

interface CloudWorkspaceListing {
  readonly workspaces: readonly CloudWorkspaceSummary[];
  readonly cloudChatSharingEnabled?: boolean;
  readonly realtimeCursor?: number;
  readonly realtimeStream?: boolean;
}

function composeBootstrapShell(
  {
    workspaces,
    cloudChatSharingEnabled = false,
    realtimeCursor,
    realtimeStream,
  }: CloudWorkspaceListing,
  retained: RetainedEvidence,
  catalog: CloudModelCatalogData,
  sharedWorkspaces: readonly CloudWorkspaceSummary[],
  ownerSharedChatsById: Readonly<Record<string, OwnerSharedChatSummary>>,
): BootstrapShellData {
  return {
    ...catalog,
    hasRetainedItems:
      retained.workspaces.length > 0 || retained.chats.length > 0,
    retainedEvidenceUnavailable: retained.unavailable,
    cloudChatSharingEnabled,
    ownerSharedChatsById,
    workspaces: [...sharedWorkspaces, ...workspaces.map(withReadableWorktrees)],
    realtimeCursor:
      typeof realtimeCursor === 'number' &&
      Number.isSafeInteger(realtimeCursor) &&
      realtimeCursor >= 0
        ? realtimeCursor
        : null,
    realtimeStream: realtimeStream !== false,
  };
}

function isWorkspaceListing(value: unknown): value is CloudWorkspaceListing {
  return isRecord(value) && Array.isArray(value.workspaces);
}

function isRetainedListing(
  value: unknown,
): value is { workspaces: readonly unknown[]; chats: readonly unknown[] } {
  return (
    isRecord(value) &&
    Array.isArray(value.workspaces) &&
    Array.isArray(value.chats)
  );
}

function isModelCatalogBody(
  value: unknown,
): value is CloudModelCatalogResponseBody {
  return isRecord(value) && Array.isArray(value.models);
}

function firstScreenSharedChats<Chat>(
  read: FirstScreenRead | undefined,
  parse: (
    value: unknown,
  ) => { chats: readonly Chat[]; nextCursor: string | null } | null,
): readonly Chat[] | null {
  const page = parse(firstScreenBody(read));
  return page === null || page.nextCursor !== null ? null : page.chats;
}

function persistedSelectedChatId(
  rowOwnerChatId: (worktreeLocalId: string) => string | undefined = (
    worktreeLocalId,
  ) => cloudChatLocalId(cloudExternalIdOf(worktreeLocalId)),
): string | undefined {
  const target = readPersistedRemoteControlTarget(CHAT_SHELL_SESSION_ID);
  return target?.kind === 'worktree'
    ? (readPersistedRemoteControlChatId(
        CHAT_SHELL_SESSION_ID,
        target.workspaceLocalId,
        target.worktreeLocalId,
      ) ?? rowOwnerChatId(target.worktreeLocalId))
    : undefined;
}

export function bootstrapShellFromFirstScreen(
  peek: (path: string) => FirstScreenRead | undefined,
  trashEnabled: boolean,
  organizationIds: readonly string[],
  catalogScope: CloudModelCatalogScope,
): BootstrapShellData | null {
  const listing = firstScreenBody(peek(CLOUD_WORKSPACES_PATH));
  if (!isWorkspaceListing(listing)) return null;
  let retained = NO_RETAINED_EVIDENCE;
  if (trashEnabled) {
    const read = peek(CLOUD_RETAINED_PATH);
    if (read === undefined) return null;
    const body = firstScreenBody(read);
    retained = isRetainedListing(body)
      ? { ...body, unavailable: false }
      : UNKNOWN_RETAINED_EVIDENCE;
  }
  const catalog = firstScreenBody(peek(modelCatalogPath(catalogScope)));
  if (!isModelCatalogBody(catalog)) return null;
  const sharedWithMe: SharedWithMeChat[] = [];
  const sharedByMe: SharedByMeChat[] = [];
  for (const organizationId of organizationIds) {
    const received = firstScreenSharedChats(
      peek(sharedChatListPath('shared-with-me', organizationId)),
      parseSharedWithMeChats,
    );
    const given = firstScreenSharedChats(
      peek(sharedChatListPath('shared-by-me', organizationId)),
      parseSharedByMeChats,
    );
    if (received === null || given === null) return null;
    sharedWithMe.push(...received);
    sharedByMe.push(...given);
  }
  return composeBootstrapShell(
    listing,
    retained,
    modelCatalogDataFrom(catalogScope, catalog),
    sharedChatProjects(sharedWithMe.flatMap(sharedChatOf)),
    ownerSharedChatsOf(sharedByMe),
  );
}

const NO_MODEL_CATALOG: CloudModelCatalogData = {
  models: [],
  modelHarnesses: {},
  defaultModelId: null,
  defaultModelBlocked: false,
};

export function provisionalShellFromFirstScreen(
  peek: (path: string) => FirstScreenRead | undefined,
  organizationIds: readonly string[],
): BootstrapShellData | null {
  if (organizationIds.length > 0) return null;
  const listing = firstScreenBody(peek(CLOUD_WORKSPACES_PATH));
  if (
    !isWorkspaceListing(listing) ||
    !listing.workspaces.some((workspace) => workspace.chats.length > 0)
  )
    return null;
  return composeBootstrapShell(
    listing,
    NO_RETAINED_EVIDENCE,
    NO_MODEL_CATALOG,
    [],
    {},
  );
}

export async function fetchBootstrapShell(
  trashEnabled: boolean,
  organizationIds: readonly string[],
  catalogScope: CloudModelCatalogScope,
  webCore: (() => Promise<WebCoreConnection>) | null,
): Promise<BootstrapShellData> {
  const sharing =
    webCore === null
      ? Promise.resolve(null)
      : webCore().then(async (connection) => {
          await webCoreOnlineOrEnded(connection);
          return sharedChatsWebCore(connection);
        });
  const [listing, retained, catalog, sharedWorkspaces, ownerSharedChatsById] =
    await Promise.all([
      webCore === null
        ? fetchJson<CloudWorkspaceListing>(CLOUD_WORKSPACES_PATH)
        : webCore()
            .then(readWorkspaceListingOverWebCore)
            .then((body) => {
              if (body === null)
                return fetchJson<CloudWorkspaceListing>(CLOUD_WORKSPACES_PATH);
              if (!isWorkspaceListing(body))
                throw new Error('The web core answered no cloud listing.');
              return body;
            }),
      trashEnabled
        ? fetchJson<{
            workspaces: readonly unknown[];
            chats: readonly unknown[];
          }>(CLOUD_RETAINED_PATH)
            .then((value) => ({ ...value, unavailable: false }))
            .catch(() => UNKNOWN_RETAINED_EVIDENCE)
        : Promise.resolve(NO_RETAINED_EVIDENCE),
      fetchModelCatalog(catalogScope, webCore),
      fetchSharedCloudChats(organizationIds, sharing),
      fetchOwnerSharedCloudChats(organizationIds, sharing),
    ]);
  return composeBootstrapShell(
    listing,
    retained,
    catalog,
    sharedWorkspaces,
    ownerSharedChatsById,
  );
}

async function fetchOwnerSharedCloudChats(
  organizationIds: readonly string[],
  sharing: Promise<WebCoreConnection | null>,
): Promise<Readonly<Record<string, OwnerSharedChatSummary>>> {
  const connection = await sharing;
  if (connection === null) return ownerSharedChatsOverRoutes(organizationIds);
  const failed: string[] = [];
  const chats = await Promise.all(
    organizationIds.map((organizationId) =>
      sharedByMeOverWebCore(connection, organizationId).catch(() => {
        failed.push(organizationId);
        return [];
      }),
    ),
  );
  const overRoutes =
    failed.length === 0 ? {} : await ownerSharedChatsOverRoutes(failed);
  return { ...ownerSharedChatsOf(chats.flat()), ...overRoutes };
}

function ownerSharedChatsOf(
  chats: readonly SharedByMeChat[],
): Readonly<Record<string, OwnerSharedChatSummary>> {
  return Object.fromEntries(
    chats.map((chat) => [
      cloudChatLocalId(chat.chatId),
      {
        containerId: chat.containerId,
        organizationId: chat.organizationId,
        hasRecipients: chat.recipientCount > 0,
        recipientCount: chat.recipientCount,
        recipientCountExact: true,
      },
    ]),
  );
}

async function ownerSharedChatsOverRoutes(
  organizationIds: readonly string[],
): Promise<Readonly<Record<string, OwnerSharedChatSummary>>> {
  const pages = await Promise.all(
    organizationIds.map((organizationId) =>
      fetchAllSharedContainerPages('shared-by-me', organizationId).catch(
        () => [],
      ),
    ),
  );
  const cloudContainers = pages.flat().filter(
    (
      container,
    ): container is SharedContainerSummary & {
      cloudChatId: string;
      organizationId: string;
    } =>
      container.containerType === 'CLOUD_CHAT' &&
      typeof container.cloudChatId === 'string' &&
      typeof container.organizationId === 'string',
  );
  const summaries = await Promise.all(
    cloudContainers.map(async (container) => {
      let recipientCount = 0;
      let recipientCountExact = true;
      try {
        let cursor: string | null = null;
        do {
          const params = new URLSearchParams({
            organizationId: container.organizationId,
          });
          if (cursor) params.set('cursor', cursor);
          const page = await fetchJson<ListSharedContainerRecipientsResponse>(
            `/account/shared-containers/${encodeURIComponent(container.id)}/recipients?${params.toString()}`,
          );
          recipientCount += page.recipients.length;
          cursor = page.nextCursor ?? null;
        } while (cursor);
      } catch {
        recipientCountExact = false;
      }
      return [
        cloudChatLocalId(container.cloudChatId),
        {
          containerId: container.id,
          organizationId: container.organizationId,
          hasRecipients: recipientCount > 0,
          recipientCount,
          recipientCountExact,
        },
      ] as const;
    }),
  );
  return Object.fromEntries(summaries);
}

type SharedCloudChatContainer = SharedContainerSummary & {
  cloudChatId: string;
  organizationId: string;
};

type SharedChatListing = Pick<
  SharedCloudChatContainer,
  | 'id'
  | 'cloudChatId'
  | 'organizationId'
  | 'ownerUserId'
  | 'title'
  | 'createdAt'
  | 'capabilities'
  | 'cloudWorkspace'
>;

interface SharedChat {
  readonly listing: SharedChatListing;
  readonly chat: CloudChatSummary;
}

function isSharedCloudChatContainer(
  container: SharedContainerSummary,
): container is SharedCloudChatContainer {
  return (
    container.containerType === 'CLOUD_CHAT' &&
    typeof container.cloudChatId === 'string' &&
    typeof container.organizationId === 'string'
  );
}

function sharedCloudChatSummary(
  container: SharedChatListing,
  coreAgentSessionId: string,
  owner: { readonly name: string; readonly image?: string } | undefined,
  task?: string,
): CloudChatSummary {
  return {
    externalId: container.cloudChatId,
    title: container.title,
    taskChatExternalId: null,
    modelDefinitionId: null,
    thinkingLevel: null,
    coreAgentSessionId,
    protocolVersion: 2,
    createdAtMs: Date.parse(container.createdAt),
    sharedFrom: {
      containerId: container.id,
      capabilities: container.capabilities,
      owner:
        owner === undefined
          ? { name: 'Owner' }
          : {
              name: owner.name,
              ...(owner.image === undefined ? {} : { image: owner.image }),
            },
      ...(container.cloudWorkspace
        ? { workspace: container.cloudWorkspace }
        : {}),
      ...(task === undefined ? {} : { task }),
    },
  };
}

function sharedChatProjectId(container: SharedChatListing): string {
  return `shared-with-me:${container.ownerUserId}:${container.organizationId}:${container.cloudWorkspace?.id ?? 'owner'}`;
}

function sharedChatProject(
  container: SharedChatListing,
  chats: readonly CloudChatSummary[],
): CloudWorkspaceSummary {
  const workspaceId = container.cloudWorkspace?.id;
  return {
    retainedChatCount: 0,
    deletionRetentionDays: DEFAULT_ARCHIVE_RETENTION_DAYS,
    externalId: sharedChatProjectId(container),
    name:
      container.cloudWorkspace?.name ??
      chats[0]?.sharedFrom?.owner.name ??
      'Owner',
    description: null,
    color: null,
    coreSandboxId: null,
    createdAtMs: Math.min(...chats.map((chat) => chat.createdAtMs)),
    ownerOrganizationId: container.organizationId,
    sharedFrom: {
      ownerUserId: container.ownerUserId,
      ...(workspaceId ? { cloudWorkspaceId: workspaceId } : {}),
    },
    chats,
  };
}

async function fetchSharedCloudChats(
  organizationIds: readonly string[],
  sharing: Promise<WebCoreConnection | null>,
): Promise<readonly CloudWorkspaceSummary[]> {
  const connection = await sharing;
  const shared =
    connection === null
      ? await sharedChatsOverRoutes(organizationIds)
      : await sharedChatsOverWebCore(connection, organizationIds);
  return sharedChatProjects(shared);
}

function sharedChatProjects(
  shared: readonly SharedChat[],
): readonly CloudWorkspaceSummary[] {
  const grouped = new Map<
    string,
    { listing: SharedChatListing; chats: CloudChatSummary[] }
  >();
  for (const { listing, chat } of shared) {
    const id = sharedChatProjectId(listing);
    const group = grouped.get(id) ?? { listing, chats: [] };
    group.chats.push(chat);
    grouped.set(id, group);
  }
  return [...grouped.values()].map(({ listing, chats }) =>
    sharedChatProject(listing, chats),
  );
}

async function sharedChatsOverRoutes(
  organizationIds: readonly string[],
): Promise<readonly SharedChat[]> {
  const pages = await Promise.all(
    organizationIds.map((organizationId) =>
      fetchAllSharedContainerPages('shared-with-me', organizationId).catch(
        () => [],
      ),
    ),
  );
  const containers = pages.flat().filter(isSharedCloudChatContainer);
  const chats = await Promise.all(
    containers.map(async (container): Promise<SharedChat | null> => {
      try {
        const [discovery, members] = await Promise.all([
          fetchJson<{ sessionId: string; protocolVersion?: 1 | 2 }>(
            `/cloud/chats/${encodeURIComponent(container.cloudChatId)}/conversation/discovery`,
          ),
          fetchJson<SearchSharedContainerMembersResponse>(
            `/account/shared-containers/members?organizationId=${encodeURIComponent(container.organizationId)}&q=${encodeURIComponent(container.ownerUserId)}&limit=1`,
          ).catch(() => null),
        ]);
        if (discovery.protocolVersion !== 2) return null;
        const owner = members?.members.find(
          (member) => member.userId === container.ownerUserId,
        );
        return {
          listing: container,
          chat: sharedCloudChatSummary(container, discovery.sessionId, owner),
        };
      } catch {
        return null;
      }
    }),
  );
  return chats.filter((chat): chat is SharedChat => chat !== null);
}

async function sharedChatsOverWebCore(
  connection: WebCoreConnection,
  organizationIds: readonly string[],
): Promise<readonly SharedChat[]> {
  const failed: string[] = [];
  const rows = await Promise.all(
    organizationIds.map((organizationId) =>
      sharedWithMeOverWebCore(connection, organizationId).catch(() => {
        failed.push(organizationId);
        return [];
      }),
    ),
  );
  const listed = rows.flat().flatMap(sharedChatOf);
  return failed.length === 0
    ? listed
    : [...listed, ...(await sharedChatsOverRoutes(failed))];
}

function sharedChatOf({
  sessionId,
  protocolVersion,
  ...row
}: SharedWithMeChat): readonly SharedChat[] {
  if (protocolVersion !== 2 || sessionId === null) return [];
  const listing: SharedChatListing = {
    id: row.containerId,
    cloudChatId: row.chatId,
    organizationId: row.organizationId,
    ownerUserId: row.owner.userId,
    title: row.title,
    createdAt: row.createdAt,
    capabilities: row.capabilities,
    ...(row.workspace === undefined ? {} : { cloudWorkspace: row.workspace }),
  };
  return [
    {
      listing,
      chat: sharedCloudChatSummary(
        listing,
        sessionId,
        row.owner,
        row.worktreeId,
      ),
    },
  ];
}

export function withRouteSharedChat(
  workspaces: readonly CloudWorkspaceSummary[],
  routeChat: ChatRouteSharedChat,
): readonly CloudWorkspaceSummary[] {
  const { container } = routeChat;
  if (!isSharedCloudChatContainer(container)) return workspaces;
  const listed = workspaces.some((workspace) =>
    workspace.chats.some((chat) => chat.externalId === container.cloudChatId),
  );
  if (listed) return workspaces;
  const chat = sharedCloudChatSummary(
    container,
    routeChat.coreAgentSessionId,
    container.owner,
  );
  const projectId = sharedChatProjectId(container);
  if (workspaces.some((workspace) => workspace.externalId === projectId)) {
    return workspaces.map((workspace) =>
      workspace.externalId === projectId
        ? {
            ...workspace,
            createdAtMs: Math.min(workspace.createdAtMs, chat.createdAtMs),
            chats: [...workspace.chats, chat],
          }
        : workspace,
    );
  }
  const sharedCount = workspaces.filter(
    (workspace) => workspace.sharedFrom !== undefined,
  ).length;
  return [
    ...workspaces.slice(0, sharedCount),
    sharedChatProject(container, [chat]),
    ...workspaces.slice(sharedCount),
  ];
}

async function fetchAllSharedContainerPages(
  listing: 'shared-with-me' | 'shared-by-me',
  organizationId: string,
): Promise<readonly SharedContainerSummary[]> {
  const containers: SharedContainerSummary[] = [];
  let cursor: string | null = null;
  do {
    const page: ListSharedContainersResponse =
      await fetchJson<ListSharedContainersResponse>(
        sharedContainerListPath(listing, organizationId, cursor),
      );
    containers.push(...(Array.isArray(page.containers) ? page.containers : []));
    cursor = typeof page.nextCursor === 'string' ? page.nextCursor : null;
  } while (cursor !== null);
  return containers;
}

export function hidesCloudSidebarLeg(web: {
  readonly offline: boolean;
  readonly reading: boolean;
  readonly listed: boolean;
}): boolean {
  return (web.offline || web.reading) && !web.listed;
}

export function createReloadRequests(): {
  request(kind: 'reconnect' | 'full'): void;
  take(): { readonly fanOut: 'lazy' | 'full'; restore(): void };
} {
  let reconnect = false;
  let full = false;
  return {
    request(kind) {
      if (kind === 'full') full = true;
      else reconnect = true;
    },
    take() {
      const fanOut = reconnect && !full ? 'lazy' : 'full';
      reconnect = false;
      full = false;
      return {
        fanOut,
        restore() {
          if (fanOut === 'full') full = true;
          else reconnect = true;
        },
      };
    },
  };
}

async function discoverChatProtocol(
  chat: CloudChatSummary,
  signal: AbortSignal,
  scope: string | undefined,
  priority?: RequestPriority,
  trustListed = true,
): Promise<1 | 2> {
  if (trustListed && chat.protocolVersion !== undefined)
    return chat.protocolVersion;
  if (scope !== undefined && chat.coreAgentSessionId !== undefined) {
    const known = await knownConversationProtocol(
      scope,
      chat.externalId,
      chat.coreAgentSessionId,
    );
    if (signal.aborted) throw new Error('Transcript bootstrap was cancelled');
    if (known !== undefined) return known;
  }
  const settleRecord =
    scope === undefined
      ? undefined
      : trackConversationDiscovery(scope, chat.externalId);
  try {
    const discovery = await fetchJson<{
      readonly sessionId: string;
      readonly protocolVersion?: 1 | 2;
    }>(
      `/cloud/chats/${encodeURIComponent(
        chat.externalId,
      )}/conversation/discovery`,
      { signal, ...(priority === undefined ? {} : { priority }) },
    );
    const protocolVersion = discovery.protocolVersion ?? 1;
    if (protocolVersion !== 1 && protocolVersion !== 2) {
      throw new Error('Conversation discovery did not match the chat session');
    }
    settleRecord?.({ sessionId: discovery.sessionId, protocolVersion });
    if (discovery.sessionId !== chat.coreAgentSessionId) {
      throw new Error('Conversation discovery did not match the chat session');
    }
    return protocolVersion;
  } finally {
    settleRecord?.(null);
  }
}

export async function fetchBootstrapTranscripts(
  shell: BootstrapShellData,
  previous: BootstrapData | null,
  signal: AbortSignal,
  onChatSettled?: (chatExternalId: string, progress: BootstrapData) => void,
  authoritativeWorkspaces: readonly CloudWorkspaceSummary[] = shell.workspaces,
  options?: {
    selectedChatId?: string;
    registerActivation?: (
      activate: (chatId: string, priority?: RequestPriority) => void,
    ) => void;
    lazy?: boolean;
    discoveryScope?: string;
    trustListedProtocol?: boolean;
    onProtocolDiscovered?: (
      chatExternalId: string,
      protocolVersion: 1 | 2,
    ) => void;
  },
): Promise<BootstrapData> {
  const { workspaces } = shell;
  const chats = workspaces.flatMap((workspace) => workspace.chats);
  const previousSessions = new Map(
    (previous?.workspaces ?? []).flatMap((workspace) =>
      workspace.chats.map(
        (chat) => [chat.externalId, chat.coreAgentSessionId] as const,
      ),
    ),
  );
  const activeTurnIdsByChat: Record<string, string> = {};
  const messagesByChat: Record<string, readonly CoreMessage[]> = {};
  const v2ChatsByExternalId: Record<string, true> = {};
  const toolActivityByChat: Record<string, readonly CloudCoreToolActivity[]> =
    {};
  const harnessWarningsByChat: Record<
    string,
    readonly CloudChatHarnessWarning[]
  > = {};
  const compactionsByChat: Record<string, readonly CloudChatCompaction[]> = {};
  const taskMessagesByChat: Record<string, readonly CoreMessage[]> = {};
  const taskErrorsByChat: Record<string, readonly CloudAgentTaskError[]> = {};
  const terminalSessionsByChat: Record<string, TerminalCloudChat> = {};
  const degradedBootstrapByChat: Record<string, true> = {};
  const unreadByChat: Record<string, true> = {};
  const executionHarnessBindingsByChat: Record<string, AnsweredHarnessBinding> =
    {};
  const snapshot = (): BootstrapData => ({
    ...shell,
    workspaces: authoritativeWorkspaces,
    activeTurnIdsByChat: { ...activeTurnIdsByChat },
    messagesByChat: { ...messagesByChat },
    v2ChatsByExternalId: { ...v2ChatsByExternalId },
    executionHarnessBindingsByChat: { ...executionHarnessBindingsByChat },
    toolActivityByChat: { ...toolActivityByChat },
    harnessWarningsByChat: { ...harnessWarningsByChat },
    compactionsByChat: { ...compactionsByChat },
    taskMessagesByChat: { ...taskMessagesByChat },
    taskErrorsByChat: { ...taskErrorsByChat },
    terminalSessionsByChat: { ...terminalSessionsByChat },
    degradedBootstrapByChat: { ...degradedBootstrapByChat },
    unreadByChat: { ...unreadByChat },
  });
  const hold = (chat: CloudChatSummary): void => {
    const cached =
      previousSessions.get(chat.externalId) === chat.coreAgentSessionId
        ? previous
        : null;
    messagesByChat[chat.externalId] =
      cached?.messagesByChat[chat.externalId] ?? [];
    toolActivityByChat[chat.externalId] =
      cached?.toolActivityByChat[chat.externalId] ?? [];
    harnessWarningsByChat[chat.externalId] =
      cached?.harnessWarningsByChat[chat.externalId] ?? [];
    compactionsByChat[chat.externalId] =
      cached?.compactionsByChat[chat.externalId] ?? [];
    taskMessagesByChat[chat.externalId] =
      cached?.taskMessagesByChat[chat.externalId] ?? [];
    taskErrorsByChat[chat.externalId] =
      cached?.taskErrorsByChat[chat.externalId] ?? [];
    degradedBootstrapByChat[chat.externalId] = true;
  };
  const load = async (
    chat: CloudChatSummary,
    priority?: RequestPriority,
  ): Promise<void> => {
    const release = (): void => {
      delete v2ChatsByExternalId[chat.externalId];
      delete degradedBootstrapByChat[chat.externalId];
      delete unreadByChat[chat.externalId];
    };
    try {
      const protocolVersion = await discoverChatProtocol(
        chat,
        signal,
        options?.discoveryScope,
        priority,
        options?.trustListedProtocol === true,
      );
      options?.onProtocolDiscovered?.(chat.externalId, protocolVersion);
      release();
      messagesByChat[chat.externalId] = [];
      if (protocolVersion === 2) v2ChatsByExternalId[chat.externalId] = true;
    } catch {
      hold(chat);
    } finally {
      onChatSettled?.(chat.externalId, snapshot());
    }
  };
  const selected =
    chats.find((chat) => chat.externalId === options?.selectedChatId) ??
    chats[0];
  const queued = chats.filter(
    (chat) =>
      chat !== selected &&
      (options?.registerActivation === undefined ||
        chat.taskChatExternalId === null ||
        chat.taskChatExternalId ===
          (selected?.taskChatExternalId ?? selected?.externalId)),
  );
  if (options?.lazy === true) {
    for (const chat of queued.splice(0)) {
      hold(chat);
      unreadByChat[chat.externalId] = true;
      if (previous?.v2ChatsByExternalId[chat.externalId] === true)
        v2ChatsByExternalId[chat.externalId] = true;
    }
  }
  const started = new Set<string>();
  const activated = new Set<string>();
  let running = 0;
  let selectedPending = true;
  let resolveInitial: () => void = () => {};
  const initial = new Promise<void>((resolve) => {
    resolveInitial = resolve;
  });
  const pump = (): void => {
    if (selectedPending) return;
    if (signal.aborted) {
      resolveInitial();
      return;
    }
    while (running < 4 && queued.length > 0) {
      const chat = queued.shift();
      if (chat === undefined) break;
      if (started.has(chat.externalId)) continue;
      started.add(chat.externalId);
      running++;
      void load(
        chat,
        activated.has(chat.externalId) ? undefined : 'low',
      ).finally(() => {
        running--;
        pump();
      });
    }
    if (running === 0 && queued.length === 0) resolveInitial();
  };
  options?.registerActivation?.((chatId, priority) => {
    const externalId = cloudExternalIdOf(chatId);
    const chat = chats.find((candidate) => candidate.externalId === externalId);
    if (!chat || started.has(externalId) || signal.aborted) return;
    const queuedIndex = queued.indexOf(chat);
    if (priority === 'low') {
      if (queuedIndex === -1) queued.push(chat);
    } else {
      activated.add(externalId);
      if (queuedIndex !== -1) queued.splice(queuedIndex, 1);
      queued.unshift(chat);
    }
    pump();
  });
  if (selected) {
    started.add(selected.externalId);
    await load(selected);
  }
  selectedPending = false;
  pump();
  await initial;
  return snapshot();
}

function waitForDelay(delayMs: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  if (delayMs <= 0) return Promise.resolve(true);
  return new Promise<boolean>((resolve) => {
    const finish = (completed: boolean): void => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      resolve(completed);
    };
    const onAbort = (): void => finish(false);
    const timer = setTimeout(() => finish(true), delayMs);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

interface WorktreeCreationAnswer {
  readonly worktree: CloudWorktreeSummaryDto | null;
  readonly pending: boolean;
  readonly blockedBy?: CloudWorktreeCreationRead['creation']['blockedBy'];
  readonly chat: unknown;
}

function readWorktreeCreationAnswer(
  value: unknown,
): WorktreeCreationAnswer | null {
  if (!isRecord(value)) return null;
  const creation = isRecord(value.creation) ? value.creation : value;
  if (typeof creation.pending !== 'boolean') return null;
  return {
    worktree: readWorktreeSummary(value.worktree),
    pending: creation.pending,
    ...((creation.blockedBy === 'insufficient-credits' ||
      creation.blockedBy === 'own-key-compute-limit' ||
      creation.blockedBy === 'model-policy-blocked' ||
      creation.blockedBy === 'model-policy-denied' ||
      creation.blockedBy === 'model-key-missing' ||
      creation.blockedBy === 'model-unavailable' ||
      creation.blockedBy === 'auto-routing-unavailable') && {
      blockedBy: creation.blockedBy,
    }),
    chat: creation.chat ?? null,
  };
}

function worktreeCreationRetryDelayMs(
  attempt: number,
  retryAfterSeconds: number | null,
): number {
  const backoff = Math.min(
    WORKTREE_CREATION_RETRY_MAX_MS,
    WORKTREE_CREATION_RETRY_BASE_MS * 2 ** attempt,
  );
  return retryAfterSeconds === null
    ? backoff
    : Math.max(retryAfterSeconds * 1000, backoff);
}

type WorktreeCreationRetryFailure =
  | {
      readonly kind: 'transient';
      readonly retryAfterSeconds: number | null;
    }
  | {
      readonly kind: 'terminal';
      readonly message: string;
      readonly reload: boolean;
      readonly missingKey?: boolean;
    };

function classifyWorktreeCreationRetryFailure(
  error: unknown,
): WorktreeCreationRetryFailure {
  if (!(error instanceof CloudRequestError)) {
    return { kind: 'transient', retryAfterSeconds: null };
  }
  const transient = (): WorktreeCreationRetryFailure => ({
    kind: 'transient',
    retryAfterSeconds: error.retryAfterSeconds,
  });
  if (error.code === 'cloud-worktree-provisioning-failed') {
    return {
      kind: 'terminal',
      message: CLOUD_WORKTREE_ERROR_COPY[error.code],
      reload: true,
    };
  }
  if (isCloudWorktreeErrorCode(error.code)) {
    return CLOUD_WORKTREE_ERROR_RETRYABLE[error.code]
      ? transient()
      : {
          kind: 'terminal',
          message: CLOUD_WORKTREE_ERROR_COPY[error.code],
          reload: false,
        };
  }
  if (
    error.code === 'gateway_key_missing' ||
    error.code === 'provider_key_missing'
  ) {
    return {
      kind: 'terminal',
      message: CLOUD_WORKTREE_CREATION_KEY_MISSING_MESSAGE,
      reload: false,
      missingKey: true,
    };
  }
  if (error.code === MODEL_POLICY_BLOCKED_CODE) {
    return {
      kind: 'terminal',
      message: MODEL_POLICY_BLOCKED_MESSAGE,
      reload: false,
    };
  }
  if ([401, 403, 404].includes(error.status)) {
    return {
      kind: 'terminal',
      message: CLOUD_WORKTREE_FIRST_CHAT_UNAVAILABLE_MESSAGE,
      reload: true,
    };
  }
  if (
    error.code !== null &&
    RETRYABLE_PROVISIONING_CODES.includes(error.code)
  ) {
    return transient();
  }
  if (error.ownKeyLimit) {
    return {
      kind: 'terminal',
      message: ownKeyLimitMessage(
        ownKeyResetDayLabel(error.ownKeyLimit.resetsAt),
      ),
      reload: false,
    };
  }
  if (error.code === INSUFFICIENT_CREDITS_CODE) {
    return {
      kind: 'terminal',
      message: INSUFFICIENT_CREDITS_MESSAGE,
      reload: false,
    };
  }
  if (
    error.code === null &&
    (error.status === 408 || error.status === 429 || error.status >= 500)
  ) {
    return transient();
  }
  return {
    kind: 'terminal',
    message:
      error.code === null
        ? CLOUD_WORKTREE_CREATION_FAILED_MESSAGE
        : error.message,
    reload: false,
  };
}

function worktreesPathFor(workspaceExternalId: string): string {
  return `/cloud/workspaces/${encodeURIComponent(workspaceExternalId)}/worktrees`;
}

function readCapabilityRef(
  value: unknown,
): { version: number; digest: string } | undefined {
  if (!isRecord(value)) return undefined;
  if (typeof value.digest !== 'string') return undefined;
  return {
    version: typeof value.version === 'number' ? value.version : 1,
    digest: value.digest,
  };
}

function readCapabilityFields(value: Record<string, unknown>): {
  capabilityBundles?: NonNullable<CloudChatSummary['capabilityBundles']>;
  capabilitySelections?: RemoteControlChatTabPluginSelections;
  inheritedCapabilitySelections?: RemoteControlChatTabPluginSelections;
  capabilityDefaultsRevision?: string;
  capabilityWarnings?: string[];
  capabilityUnavailable?: CapabilityUnavailable[];
} {
  const activeBundle = isRecord(value.capabilityBundles)
    ? readCapabilityRef(value.capabilityBundles.activeBundle)
    : undefined;
  const pendingBundle = isRecord(value.capabilityBundles)
    ? readCapabilityRef(value.capabilityBundles.pendingBundle)
    : undefined;
  const warnings =
    Array.isArray(value.capabilityWarnings) &&
    value.capabilityWarnings.every(
      (entry): entry is string => typeof entry === 'string',
    )
      ? value.capabilityWarnings
      : undefined;
  const selections = isRecord(value.capabilitySelections)
    ? readPluginSelections(value.capabilitySelections)
    : undefined;
  const inheritedSelections = isRecord(value.inheritedCapabilitySelections)
    ? readPluginSelections(value.inheritedCapabilitySelections)
    : undefined;
  return {
    ...(activeBundle !== undefined || pendingBundle !== undefined
      ? {
          capabilityBundles: {
            ...(activeBundle !== undefined ? { activeBundle } : {}),
            ...(pendingBundle !== undefined ? { pendingBundle } : {}),
          },
        }
      : {}),
    ...(selections !== undefined ? { capabilitySelections: selections } : {}),
    ...(selections !== undefined && inheritedSelections !== undefined
      ? { inheritedCapabilitySelections: inheritedSelections }
      : {}),
    ...(typeof value.capabilityDefaultsRevision === 'string'
      ? { capabilityDefaultsRevision: value.capabilityDefaultsRevision }
      : {}),
    ...(warnings !== undefined ? { capabilityWarnings: warnings } : {}),
    ...((): { capabilityUnavailable?: CapabilityUnavailable[] } => {
      const unavailable = readCapabilityUnavailable(
        value.capabilityUnavailable,
      );
      return unavailable === undefined
        ? {}
        : { capabilityUnavailable: unavailable };
    })(),
  };
}

function readPluginSelections(
  value: Record<string, unknown>,
): RemoteControlChatTabPluginSelections | undefined {
  if (
    !Array.isArray(value.collectionIds) ||
    !Array.isArray(value.skillRefs) ||
    !Array.isArray(value.pluginRefs)
  ) {
    return undefined;
  }
  const stringsOf = (entries: unknown[]): string[] =>
    entries.filter((entry): entry is string => typeof entry === 'string');
  return {
    collectionIds: stringsOf(value.collectionIds),
    skillRefs: value.skillRefs.flatMap((entry) =>
      isRecord(entry) &&
      typeof entry.sourceId === 'string' &&
      typeof entry.skillName === 'string'
        ? [{ sourceId: entry.sourceId, skillName: entry.skillName }]
        : [],
    ),
    pluginRefs: value.pluginRefs.flatMap((entry) =>
      isRecord(entry) &&
      typeof entry.marketplaceId === 'string' &&
      typeof entry.pluginName === 'string'
        ? [{ marketplaceId: entry.marketplaceId, pluginName: entry.pluginName }]
        : [],
    ),
    mcpServerRefs: Array.isArray(value.mcpServerRefs)
      ? value.mcpServerRefs.flatMap((entry) =>
          isRecord(entry) &&
          typeof entry.serverId === 'string' &&
          typeof entry.configId === 'string'
            ? [{ serverId: entry.serverId, configId: entry.configId }]
            : [],
        )
      : [],
    ...(isTryItCapabilityArray(value.unresolvedCapabilities) &&
    value.unresolvedCapabilities.length > 0
      ? {
          unresolvedCapabilities: normalizeTryItCapabilities(
            value.unresolvedCapabilities,
          ),
        }
      : {}),
  };
}

function webCoreChatTarget(
  state: RemoteControlSessionShellState | null,
  chatId: string,
): WebCoreChatTarget | null {
  const scope = state === null ? null : webCoreChatScope(state, chatId);
  return scope === null
    ? null
    : { ...scope, chatId: cloudExternalIdOf(chatId) };
}

function webCoreCommandTarget(
  state: RemoteControlSessionShellState | null,
  sharedChatScopes: Readonly<
    Record<
      string,
      { readonly workspaceId: string; readonly worktreeId: string }
    >
  >,
  connection: WebCoreConnection | null,
  chatId: string,
): (WebCoreChatTarget & { readonly recipient?: true }) | null {
  const scope =
    state === null || connection === null
      ? null
      : webCoreCommandScope(state, sharedChatScopes, connection, chatId);
  return scope === null
    ? null
    : { ...scope, chatId: cloudExternalIdOf(chatId) };
}

const WORKSPACE_DEFAULTS_CHANGED_CODE = 'workspace_defaults_changed';

async function saveChatCapabilities(
  connection: WebCoreConnection | null,
  state: RemoteControlSessionShellState | null,
  chatId: string,
  pluginSelections: Record<string, unknown>,
  headers: Readonly<Record<string, string>> = {},
  basedOnDefaultsRevision?: string,
): Promise<CloudCapabilitiesResponse | null> {
  const target = webCoreChatTarget(state, chatId);
  const answer =
    connection === null || target === null
      ? undefined
      : await savePluginSelectionsOverWebCore(
          connection,
          target,
          pluginSelections,
          basedOnDefaultsRevision,
        );
  if (answer === undefined)
    return fetchJson<CloudCapabilitiesResponse>(
      `/cloud/chats/${encodeURIComponent(cloudExternalIdOf(chatId))}/capabilities`,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify({
          pluginSelections,
          ...(basedOnDefaultsRevision === undefined
            ? {}
            : { basedOnDefaultsRevision }),
        }),
      },
    );
  if (answer === null) return null;
  const saved: CloudCapabilitiesResponse = JSON.parse(JSON.stringify(answer));
  return saved;
}

export function readChatSummary(value: unknown): CloudChatSummary | null {
  if (!isRecord(value)) return null;
  if (typeof value.externalId !== 'string') return null;
  if (typeof value.coreAgentSessionId !== 'string') return null;
  if (typeof value.createdAtMs !== 'number') return null;
  return {
    externalId: value.externalId,
    title: typeof value.title === 'string' ? value.title : null,
    taskChatExternalId:
      typeof value.taskChatExternalId === 'string'
        ? value.taskChatExternalId
        : null,
    ...(typeof value.worktreeId === 'string'
      ? { worktreeId: value.worktreeId }
      : {}),
    modelDefinitionId:
      typeof value.modelDefinitionId === 'string'
        ? value.modelDefinitionId
        : null,
    ...(value.modelSelectionMode === 'auto'
      ? { modelSelectionMode: 'auto' as const }
      : {}),
    thinkingLevel:
      typeof value.thinkingLevel === 'string' ? value.thinkingLevel : null,
    ...(typeof value.fastMode === 'boolean'
      ? { fastMode: value.fastMode }
      : {}),
    coreAgentSessionId: value.coreAgentSessionId,
    createdAtMs: value.createdAtMs,
    ...(isRecord(value.sharedFrom) &&
    typeof value.sharedFrom.containerId === 'string' &&
    isRecord(value.sharedFrom.owner) &&
    typeof value.sharedFrom.owner.name === 'string'
      ? {
          sharedFrom: {
            containerId: value.sharedFrom.containerId,
            ...(isSharedContainerCapabilitySet(value.sharedFrom.capabilities)
              ? { capabilities: value.sharedFrom.capabilities }
              : {}),
            owner: {
              name: value.sharedFrom.owner.name,
              ...(typeof value.sharedFrom.owner.image === 'string'
                ? { image: value.sharedFrom.owner.image }
                : {}),
            },
            ...(isRecord(value.sharedFrom.workspace) &&
            typeof value.sharedFrom.workspace.id === 'string' &&
            typeof value.sharedFrom.workspace.name === 'string'
              ? {
                  workspace: {
                    id: value.sharedFrom.workspace.id,
                    name: value.sharedFrom.workspace.name,
                  },
                }
              : {}),
            ...(typeof value.sharedFrom.task === 'string'
              ? { task: value.sharedFrom.task }
              : {}),
          },
        }
      : {}),
    ...readCapabilityFields(value),
  };
}

interface CloudWorkspaceSummaryRead {
  readonly workspace: CloudWorkspaceSummary;
  readonly hasUnreadableWorktrees: boolean;
}

export function readWorkspaceSummary(
  value: unknown,
): CloudWorkspaceSummaryRead | null {
  if (!isRecord(value)) return null;
  const execution = readCloudWorkspaceRowExecution(value);
  if (
    typeof value.externalId !== 'string' ||
    typeof value.name !== 'string' ||
    typeof value.createdAtMs !== 'number' ||
    execution === null
  ) {
    return null;
  }
  const chats = Array.isArray(value.chats)
    ? value.chats.map(readChatSummary)
    : [];
  const worktrees =
    execution.executionKind === 'REPOSITORY'
      ? readWorktreeRows(value.worktrees)
      : { rows: undefined, unreadable: false };
  const workspace: CloudWorkspaceSummary = {
    ...readCloudItemGroupProjection(value),
    ...(typeof value.defaultModelDefinitionId === 'string'
      ? { defaultModelDefinitionId: value.defaultModelDefinitionId }
      : {}),
    ...(value.chatsHome === true ? { chatsHome: true as const } : {}),
    externalId: value.externalId,
    name: value.name,
    executionKind: execution.executionKind,
    repository: execution.repository,
    ...(worktrees.rows === undefined ? {} : { worktrees: worktrees.rows }),
    description:
      typeof value.description === 'string' ? value.description : null,
    color: typeof value.color === 'string' ? value.color : null,
    coreSandboxId:
      typeof value.coreSandboxId === 'string' ? value.coreSandboxId : null,
    createdAtMs: value.createdAtMs,
    ownerOrganizationId:
      typeof value.ownerOrganizationId === 'string'
        ? value.ownerOrganizationId
        : null,
    retainedChatCount:
      typeof value.retainedChatCount === 'number' ? value.retainedChatCount : 0,
    deletionRetentionDays:
      typeof value.deletionRetentionDays === 'number'
        ? value.deletionRetentionDays
        : DEFAULT_ARCHIVE_RETENTION_DAYS,
    chats: chats.filter((chat): chat is CloudChatSummary => chat !== null),
    ...(isRecord(value.sharedFrom) &&
    typeof value.sharedFrom.ownerUserId === 'string'
      ? {
          sharedFrom: {
            ownerUserId: value.sharedFrom.ownerUserId,
            ...(typeof value.sharedFrom.cloudWorkspaceId === 'string'
              ? { cloudWorkspaceId: value.sharedFrom.cloudWorkspaceId }
              : {}),
          },
        }
      : {}),
  };
  return { workspace, hasUnreadableWorktrees: worktrees.unreadable };
}

function overlayContinuedChatSummaries(
  workspaces: readonly CloudWorkspaceSummary[],
  continuedByChat: ReadonlyMap<string, CloudChatSummary>,
  confirmedChatIds?: ReadonlySet<string>,
): readonly CloudWorkspaceSummary[] {
  if (continuedByChat.size === 0) return workspaces;
  return workspaces.map((workspace) => {
    let changed = false;
    const chats = workspace.chats.map((chat) => {
      const chatId = cloudChatLocalId(chat.externalId);
      if (confirmedChatIds?.has(chatId)) return chat;
      const continued = continuedByChat.get(chatId);
      if (continued === undefined) return chat;
      changed = true;
      return { ...chat, ...continued };
    });
    return changed ? { ...workspace, chats } : workspace;
  });
}

function defaultModelDefinitionId(catalog: ModelCatalog): string | undefined {
  return catalog.find((option) => option.isDefault === true)?.id;
}

function unlockedImplicitModel(
  catalog: ModelCatalog,
  modelDefinitionId: string | undefined,
): string | undefined {
  return catalog.find((option) => option.id === modelDefinitionId)
    ?.libraryEligibility === 'locked'
    ? undefined
    : modelDefinitionId;
}

function commandError(
  commandId: string,
  error: string,
): SubmitBrowserRemoteControlCommandResponse {
  return { commandId, queuedWhileReconnecting: false, error };
}

function cloudWorkspaceCreateCommandResponse(
  commandId: string,
  outcome: CloudWorkspaceCreateOutcome,
): SubmitBrowserRemoteControlCommandResponse {
  const base = { commandId, queuedWhileReconnecting: false };
  switch (outcome.kind) {
    case 'ready':
      return outcome.workspaceId === null
        ? base
        : { ...base, result: { workspaceId: outcome.workspaceId } };
    case 'pending':
      return {
        ...base,
        result: {
          workspaceId: outcome.workspaceId,
          repositoryProvisioningState: 'PENDING',
        },
      };
    case 'failed-with-workspace':
    case 'failed-before-workspace': {
      const { failure } = outcome;
      return {
        ...base,
        error: failure.message,
        ...(failure.code === null ? {} : { errorCode: failure.code }),
        ...(failure.details === null ? {} : { errorDetails: failure.details }),
        ...(outcome.kind === 'failed-with-workspace'
          ? { result: { workspaceId: outcome.workspaceId } }
          : {}),
      };
    }
  }
}

function chainPerChat<T>(
  chains: Map<string, Promise<void>>,
  chatId: string,
  run: () => Promise<T>,
): Promise<T> {
  const previous = chains.get(chatId) ?? Promise.resolve();
  const settled = previous.then(run);
  const tail = settled.then(
    () => undefined,
    () => undefined,
  );
  chains.set(chatId, tail);
  void tail.then(() => {
    if (chains.get(chatId) === tail) {
      chains.delete(chatId);
    }
  });
  return settled;
}

function patchShellStateWithQueuedMessages(
  state: RemoteControlSessionShellState,
  chatId: string,
  queuedMessages: RemoteControlQueuedMessage[],
): RemoteControlSessionShellState {
  let changed = false;
  const chatSummaries = state.chatSummaries.map((summary) => {
    if (summary.chatId !== chatId) return summary;
    changed = true;
    return { ...summary, queuedMessages };
  });
  return changed ? { ...state, chatSummaries } : state;
}

function sameConversationBinding(
  left: ConversationPresentationView,
  right: ConversationPresentationView,
): boolean {
  return (
    left.binding?.coreSessionId === right.binding?.coreSessionId &&
    left.binding?.bindingGeneration === right.binding?.bindingGeneration &&
    left.binding?.authGeneration === right.binding?.authGeneration &&
    left.binding?.accountKey === right.binding?.accountKey
  );
}

function reapplyConversationQueueProjection(
  state: RemoteControlSessionShellState,
  boundConversations: ReadonlyMap<string, BoundConversation>,
  followUpQueue: BrowserCloudFollowUpQueue,
  userMessageIdFor: (clientRequestId: string) => string | undefined,
): RemoteControlSessionShellState {
  let next = state;
  for (const summary of state.chatSummaries) {
    const bound = boundConversations.get(summary.chatId);
    const view = bound?.view;
    const followUpMessages = followUpQueue.project(summary.chatId);
    if (view?.binding?.protocolVersion !== 2 && followUpMessages.length === 0) {
      continue;
    }
    const projectedMessages =
      view?.binding?.protocolVersion === 2
        ? projectConversationV2QueuedMessages(
            view,
            userMessageIdFor,
            bound?.queue.isEditing,
          )
        : [];
    const queuedMessageIds = new Set(projectedMessages.map(({ id }) => id));
    const queuedMessages = [
      ...projectedMessages,
      ...followUpMessages.filter(({ id }) => !queuedMessageIds.has(id)),
    ];
    next = patchShellStateWithQueuedMessages(
      next,
      summary.chatId,
      queuedMessages,
    );
    if (view?.binding?.protocolVersion !== 2) continue;
    next = projectCloudChatSnapshot(next, summary.chatId, view);
  }
  return next;
}

function capabilitySelectionsKey(selections: Record<string, unknown>): string {
  const refs = (value: unknown): string[] =>
    Array.isArray(value)
      ? [...new Set(value.map((entry) => JSON.stringify(entry)))].sort()
      : [];
  return JSON.stringify([
    refs(selections.collectionIds),
    refs(selections.skillRefs),
    refs(selections.pluginRefs),
    refs(selections.mcpServerRefs),
    isTryItCapabilityArray(selections.unresolvedCapabilities)
      ? [
          ...new Set(
            selections.unresolvedCapabilities.map((entry) =>
              buildTryItCapabilityKey('', entry),
            ),
          ),
        ].sort()
      : [],
  ]);
}

export interface UseCloudWorkspacesInput {
  readonly trashEnabled?: boolean;
  readonly enabled: boolean;
  readonly accountKey?: string;
  readonly authGeneration?: string;
  readonly organizationIds?: readonly string[];
  readonly activeWorkspaceId?: string;
  readonly activeOrganizationId?: string;
  readonly routeSharedChat?: ChatRouteSharedChat;
  readonly routeChatId?: string;
  readonly cloudGitEnabled?: boolean;
  readonly worktreeCreationAvailable?: boolean;
  readonly onModelLibraryRefusal?: (refusal: CloudModelLibraryRefusal) => void;
  readonly durableTerminals?: DurableTerminalConnection | null | false;
  readonly webCore?: WebCoreConnection | null;
  readonly webCoreEnabled?: boolean;
  readonly providerApiKeys?: boolean;
}

interface InitialCloudShell {
  readonly shell: BootstrapShellData;
  readonly catalog: CloudModelCatalogData | null;
  readonly provisional: boolean;
  readonly shellState: RemoteControlSessionShellState;
  readonly policyFallbackModelId: string | undefined;
  readonly pendingChatIds: readonly string[];
}

function initialCloudShell(
  fetched: BootstrapShellData | null,
  routeShared: ChatRouteSharedChat | null,
  provisional = false,
): InitialCloudShell | null {
  if (fetched === null) return null;
  const workspaces =
    routeShared === null
      ? fetched.workspaces
      : withRouteSharedChat(fetched.workspaces, routeShared);
  const shell =
    workspaces === fetched.workspaces ? fetched : { ...fetched, workspaces };
  const pendingChatIds = shell.workspaces.flatMap((workspace) =>
    workspace.chats.map((chat) => cloudChatLocalId(chat.externalId)),
  );
  if (provisional)
    return {
      shell,
      catalog: null,
      provisional,
      shellState: withdrawShellStateModelCatalog(
        buildCloudShellState(
          shell.workspaces,
          toModelCatalog([], null),
          {},
          {},
          {},
          {},
          {},
          {},
        ),
      ),
      policyFallbackModelId: undefined,
      pendingChatIds,
    };
  const catalog = modelCatalogDataOf(shell);
  const held = heldModelCatalogProjectionOf(catalog, {
    ...(catalog.catalogWorkspaceId === undefined
      ? {}
      : { workspaceId: catalog.catalogWorkspaceId }),
    ...(catalog.catalogOrganizationId === undefined
      ? {}
      : { organizationId: catalog.catalogOrganizationId }),
  });
  return {
    shell,
    catalog,
    provisional,
    shellState: buildCloudShellState(
      shell.workspaces,
      held.catalog,
      {},
      {},
      held.modelHarnesses,
      {},
      {},
      {},
    ),
    policyFallbackModelId: held.policyFallbackModelId,
    pendingChatIds,
  };
}

const EMPTY_ORGANIZATION_IDS: readonly string[] = [];

const CLOUD_CHAT_ANNOUNCEMENT_DELAY_MS = 250;

function whenBrowserIdle(work: () => void): () => void {
  const { requestIdleCallback: requestIdle, cancelIdleCallback: cancelIdle } =
    window;
  if (typeof requestIdle === 'function' && typeof cancelIdle === 'function') {
    const handle = requestIdle(work, { timeout: 2000 });
    return () => cancelIdle(handle);
  }
  const timer = setTimeout(work, 0);
  return () => clearTimeout(timer);
}

export function useCloudWorkspaces({
  enabled,
  accountKey,
  authGeneration,
  trashEnabled = false,
  organizationIds = EMPTY_ORGANIZATION_IDS,
  activeWorkspaceId,
  activeOrganizationId,
  routeSharedChat,
  routeChatId,
  cloudGitEnabled = false,
  worktreeCreationAvailable = false,
  onModelLibraryRefusal,
  durableTerminals = false,
  webCore = null,
  webCoreEnabled = false,
  providerApiKeys = false,
}: UseCloudWorkspacesInput): CloudWorkspaces {
  const billingFeePercent = useTopUpFeePercent();
  const webCoreRef = useRef(webCore);
  const webCoreEnabledRef = useRef(webCoreEnabled);
  const sharedChatScopesRef = useRef<
    Readonly<
      Record<
        string,
        { readonly workspaceId: string; readonly worktreeId: string }
      >
    >
  >({});
  const webCoreWaitersRef = useRef<((connection: WebCoreConnection) => void)[]>(
    [],
  );
  useEffect(() => {
    webCoreRef.current = webCore;
    webCoreEnabledRef.current = webCoreEnabled;
    if (webCore === null) return;
    for (const waiter of webCoreWaitersRef.current.splice(0)) waiter(webCore);
  }, [webCore, webCoreEnabled]);
  const awaitWebCore = useCallback(
    (): Promise<WebCoreConnection> =>
      webCoreRef.current === null
        ? new Promise((resolve) => webCoreWaitersRef.current.push(resolve))
        : Promise.resolve(webCoreRef.current),
    [],
  );
  const webCoreSnapshot = useSyncExternalStore(
    useCallback(
      (listener: () => void) => webCore?.subscribe(listener) ?? (() => {}),
      [webCore],
    ),
    () => webCore?.getSnapshot() ?? null,
    () => null,
  );
  const webCoreOffline =
    (webCoreSnapshot?.state === 'offline' &&
      !webCoreRefused(webCoreSnapshot)) ||
    webCoreSnapshot?.state === 'closed';
  const backgroundChats = useWebCoreBackgroundChats({
    enabled: webCoreEnabled,
    accountKey,
    authGeneration,
  });
  useEffect(() => backgroundChats?.start(), [backgroundChats]);
  const webCoreOnlineGeneration =
    webCoreSnapshot?.state === 'online' ? webCoreSnapshot.generation : null;
  useEffect(() => {
    backgroundChats?.setConnection(
      webCore?.invoker ?? null,
      webCoreOnlineGeneration,
    );
  }, [backgroundChats, webCore, webCoreOnlineGeneration]);
  const background = useSyncExternalStore(
    useCallback(
      (listener: () => void) =>
        backgroundChats?.subscribe(listener) ?? (() => {}),
      [backgroundChats],
    ),
    () => backgroundChats?.getSnapshot() ?? NO_BACKGROUND_CHATS,
    () => NO_BACKGROUND_CHATS,
  );
  const modelLibraryIdentity = useMemo(
    () => ({ accountKey, authGeneration, enabled }),
    [accountKey, authGeneration, enabled],
  );
  const modelLibraryIdentityRef = useRef(modelLibraryIdentity);
  const sourceAddIdentityRef = useRef<typeof modelLibraryIdentity | null>(
    modelLibraryIdentity,
  );
  useLayoutEffect(() => {
    sourceAddIdentityRef.current = modelLibraryIdentity;
    return (): void => {
      sourceAddIdentityRef.current = null;
    };
  }, [modelLibraryIdentity]);
  const onModelLibraryRefusalRef = useRef(onModelLibraryRefusal);
  useEffect(() => {
    onModelLibraryRefusalRef.current = onModelLibraryRefusal;
  }, [onModelLibraryRefusal]);
  const organizationAccount = useWorkspaceContextOrganizations();
  const organizationOperationsEligible =
    accountKey !== undefined &&
    String(organizationAccount.accountId) === accountKey &&
    organizationAccount.personalOrganizationId !== null;
  const routeSharedChatRef = useRef(routeSharedChat ?? null);
  const firstScreen = useFirstScreen();
  const [initial] = useState((): InitialCloudShell | null => {
    if (!enabled || firstScreen === null) return null;
    const peek = (path: string): FirstScreenRead | undefined =>
      firstScreen.peek(path);
    return (
      initialCloudShell(
        bootstrapShellFromFirstScreen(peek, trashEnabled, organizationIds, {
          ...(activeWorkspaceId === undefined
            ? {}
            : { workspaceId: activeWorkspaceId }),
          ...(activeOrganizationId === undefined
            ? {}
            : { organizationId: activeOrganizationId }),
        }),
        routeSharedChat ?? null,
      ) ??
      (firstScreen.pending
        ? initialCloudShell(
            provisionalShellFromFirstScreen(peek, organizationIds),
            routeSharedChat ?? null,
            true,
          )
        : null)
    );
  });
  const [discardedWorktreeIds] = useState((): readonly string[] => {
    const rows = initial?.shellState?.worktrees;
    if (rows === undefined || !accountKey) return [];
    const scope = { accountKey, sessionId: CHAT_SHELL_SESSION_ID };
    const moves = movedCloudWorktrees(scope, null, rows);
    for (const move of moves)
      discardMovedCloudWorktreeClientState({ ...scope, ...move });
    return moves.map((move) => move.worktreeLocalId);
  });
  const terminalRuntime = useCloudTerminalRuntime({
    enabled,
    accountKey,
    authGeneration,
    discardWorktreeIds: discardedWorktreeIds,
    durableTerminals,
  });

  const purgeTerminalHistory = useCallback(
    async (
      items: readonly {
        kind: 'chat' | 'workspace' | 'worktree';
        externalId: string;
      }[],
    ): Promise<void> => {
      if (!terminalRuntime) return;
      for (const item of items) {
        if (item.kind === 'workspace')
          await terminalRuntime.purgeProject(
            cloudWorkspaceLocalId(item.externalId),
          );
        else
          await terminalRuntime.purgeWorktrees([
            cloudWorktreeLocalId(item.externalId),
          ]);
      }
    },
    [terminalRuntime],
  );

  const earlyActivationsRef = useRef<string[]>([]);
  const [earlyActivatedChatIds, setEarlyActivatedChatIds] = useState<
    readonly string[]
  >([]);
  const openedChatIdsRef = useRef(new Set<string>());
  const activateTranscriptRef = useRef<(chatId: string) => void>((chatId) => {
    openedChatIdsRef.current.add(chatId);
    const kept = [
      ...earlyActivationsRef.current.filter((id) => id !== chatId),
      chatId,
    ];
    earlyActivationsRef.current = kept;
    setEarlyActivatedChatIds(kept);
  });
  const showTranscriptRef = useRef<(chatId: string) => void>(() => {});
  const [transcriptFanOuts, setTranscriptFanOuts] = useState(0);
  const reloadRequestsRef = useRef(createReloadRequests());
  const createdCapabilitySelectionsRef = useRef(new Map<string, string>());
  const debugCreatedChatsRef = useRef(new Map<string, CloudChatSummary>());
  const debugActivityRef = useRef(new Map<string, CloudChatDebugActivity>());
  const debugActivityRevisionByChatRef = useRef(new Map<string, number>());
  const firstScreenShellRef = useRef(
    initial?.provisional === true ? null : (initial?.shell ?? null),
  );
  const [firstScreenShellState] = useState(
    () =>
      (
        peek: (path: string) => FirstScreenRead | undefined,
      ): ServedShellState | null => {
        if (!enabled) return null;
        const built = initialCloudShell(
          bootstrapShellFromFirstScreen(peek, trashEnabled, organizationIds, {
            ...(activeWorkspaceId === undefined
              ? {}
              : { workspaceId: activeWorkspaceId }),
            ...(activeOrganizationId === undefined
              ? {}
              : { organizationId: activeOrganizationId }),
          }),
          routeSharedChat ?? null,
        );
        if (built === null || built.catalog === null) return null;
        return {
          state: built.shellState,
          catalogOwner: {
            ...(built.catalog.catalogWorkspaceId === undefined
              ? {}
              : { workspaceId: built.catalog.catalogWorkspaceId }),
            ...(built.catalog.catalogOrganizationId === undefined
              ? {}
              : { organizationId: built.catalog.catalogOrganizationId }),
          },
        };
      },
  );
  const pendingFirstScreenRef = useRef(
    enabled &&
      (initial === null || initial.provisional) &&
      firstScreen?.pending === true
      ? firstScreen
      : null,
  );
  const [bootstrap, setBootstrap] = useState<BootstrapData | null>(null);
  useEffect(() => {
    cloudBackgroundWorkStore.reset();
  }, [accountKey]);
  useEffect(() => {
    cloudAgentTaskStore.reset();
    cloudWakeStore.reset();
    conversationV2SendRefusals.reset();
    cloudInteractionStore.reset();
    cloudAgentTaskReconciler.reset();
  }, [accountKey]);
  useEffect(
    () =>
      cloudInteractionStore.connectWebCore(
        () => webCoreRef.current,
        (chatId) =>
          boundConversationsRef.current.get(chatId)?.view.binding
            ?.protocolVersion === 2
            ? webCoreCommandTarget(
                shellStateRef.current,
                sharedChatScopesRef.current,
                webCoreRef.current,
                chatId,
              )
            : null,
      ),
    [],
  );
  useEffect(() => cloudAgentTaskReconciler.start(() => webCoreRef.current), []);
  useEffect(
    () => cloudAgentTaskStore.connectWebCore(() => webCoreRef.current),
    [],
  );
  const bootstrapToolActivityByChat = bootstrap?.toolActivityByChat;
  useEffect(() => {
    for (const [chatExternalId, activity] of Object.entries(
      bootstrapToolActivityByChat ?? {},
    ))
      cloudAgentTaskStore.publish(
        cloudChatLocalId(chatExternalId),
        toolActivityAgentTasks(activity),
      );
  }, [bootstrapToolActivityByChat]);
  const backgroundTaskCounts = useCloudBackgroundTaskCounts();
  const [taggedBootstrapShell, setTaggedBootstrapShell] = useState<{
    readonly accountKey: string | undefined;
    readonly shell: BootstrapShellData;
  } | null>(() =>
    initial === null ? null : { accountKey, shell: initial.shell },
  );
  const bootstrapShell = taggedBootstrapShell?.shell ?? null;
  const [clientShellLoaded, setClientShellLoaded] = useState(false);
  const accountBootstrapShell =
    taggedBootstrapShell?.accountKey === accountKey ? bootstrapShell : null;
  const stageOneCommitWaitersRef = useRef<(() => void)[]>([]);
  const listingWaitersRef = useRef<ListingWaiter[]>([]);
  useEffect(() => {
    const waiters = stageOneCommitWaitersRef.current;
    stageOneCommitWaitersRef.current = [];
    for (const release of waiters) release();
  }, [taggedBootstrapShell]);
  const latestBootstrapRef = useRef<BootstrapData | null>(null);
  const [modelCatalogData, setModelCatalogData] =
    useState<CloudModelCatalogData | null>(initial?.catalog ?? null);
  const modelCatalogDataRef = useRef<CloudModelCatalogData | null>(
    initial?.catalog ?? null,
  );
  const [catalogIdentity, setCatalogIdentity] = useState(modelLibraryIdentity);
  if (catalogIdentity !== modelLibraryIdentity) {
    setCatalogIdentity(modelLibraryIdentity);
    setModelCatalogData(null);
  }
  useLayoutEffect(() => {
    if (modelLibraryIdentityRef.current !== modelLibraryIdentity) {
      modelCatalogDataRef.current = null;
    }
    modelLibraryIdentityRef.current = modelLibraryIdentity;
  }, [modelLibraryIdentity]);
  const catalogScope = useMemo<CloudModelCatalogScope>(
    () => ({
      ...(activeWorkspaceId === undefined
        ? {}
        : { workspaceId: activeWorkspaceId }),
      ...(activeOrganizationId === undefined
        ? {}
        : { organizationId: activeOrganizationId }),
    }),
    [activeWorkspaceId, activeOrganizationId],
  );
  const catalogScopeRef = useRef(catalogScope);
  const bootstrapCatalogScopeRef = useRef<CloudModelCatalogScope | null>(null);
  const projectedCatalogDataRef = useRef<CloudModelCatalogData | null>(
    initial?.catalog ?? null,
  );
  const streamIdentity = `${accountKey ?? ''}|${authGeneration ?? ''}`;
  const streamIdentityRef = useRef(streamIdentity);
  useEffect(() => {
    streamIdentityRef.current = streamIdentity;
  }, [streamIdentity]);
  const [settledStreamSource, setSettledStreamSource] = useState<{
    readonly identity: string;
    readonly cursor: number | null;
    readonly available: boolean;
  } | null>(null);
  const bootstrapWorkspacesRef = useRef<readonly CloudWorkspaceSummary[]>(
    initial?.shell.workspaces ?? [],
  );
  const routeChatIdRef = useRef(
    routeChatId === undefined ? undefined : cloudChatLocalId(routeChatId),
  );
  const [transcriptPendingChatIds, setTranscriptPendingChatIds] = useState<
    readonly string[]
  >(() => initial?.pendingChatIds ?? []);
  const firstSendChatIdsRef = useRef(new Set<string>());
  const settleFirstSendChat = useCallback((chatId: string): void => {
    if (!firstSendChatIdsRef.current.delete(chatId)) return;
    setTranscriptPendingChatIds((current) =>
      current.includes(chatId)
        ? current.filter((pendingChatId) => pendingChatId !== chatId)
        : current,
    );
  }, []);
  const [bootstrapError, setBootstrapError] = useState<string | null>(null);
  const [lostSharedChatState, setLostSharedChatState] = useState<{
    scope: string;
    containers: Readonly<Record<string, string | null>>;
  } | null>(null);
  const lostSharedChatContainers = useMemo(
    () =>
      lostSharedChatState?.scope === streamIdentity
        ? lostSharedChatState.containers
        : {},
    [lostSharedChatState, streamIdentity],
  );
  const lostSharedChatIds = useMemo(
    () => Object.keys(lostSharedChatContainers),
    [lostSharedChatContainers],
  );
  const [sharedSinceByChat, setSharedSinceByChat] = useState<
    Readonly<Record<string, string | null | undefined>>
  >({});
  const [sharedActorByChat, setSharedActorByChat] = useState<
    Readonly<Record<string, ConversationSnapshot['actor']>>
  >({});
  const [protocolVersionByChat, setProtocolVersionByChat] = useState<
    Readonly<Record<string, 1 | 2>>
  >({});
  const protocolVersionByChatRef = useRef(protocolVersionByChat);
  // eslint-disable-next-line react-hooks/refs -- callbacks read the latest value
  protocolVersionByChatRef.current = protocolVersionByChat;
  const [bootstrapSettlementRevision, setBootstrapSettlementRevision] =
    useState(0);
  const [answeredFileSourceRevision, setAnsweredFileSourceRevision] =
    useState(0);
  const [terminalSessionsByChat, setTerminalSessionsByChat] = useState<
    Readonly<Record<string, TerminalCloudChat>>
  >({});
  const [baseShellState, setBaseShellState] =
    useState<RemoteControlSessionShellState | null>(
      initial?.shellState ?? null,
    );
  const [streamingActivity, setStreamingActivity] =
    useState<CloudStreamingActivity>({
      optimisticPendingChatIds: [],
      liveMessages: new Map(),
    });
  const [threadRunningChatIds, setThreadRunningChatIds] = useState<
    ReadonlySet<string>
  >(() => new Set());
  const threadRunningRef = useRef(new Set<string>());
  const viewActivityRef = useRef(
    new Map<
      string,
      { readonly running: boolean; readonly attached: boolean }
    >(),
  );
  const [deliveringChatIds, setDeliveringChatIds] = useState<
    ReadonlySet<string>
  >(() => new Set());
  const [discoveringChatIds, setDiscoveringChatIds] = useState<
    ReadonlySet<string>
  >(() => new Set());
  const [conversationLoadErrorByChat, setConversationLoadErrorByChat] =
    useState<Readonly<Record<string, string>>>({});
  const [olderPageErrorByChat, setOlderPageErrorByChat] = useState<
    Readonly<
      Record<string, { readonly message: string; readonly retryable: boolean }>
    >
  >({});
  const noteOlderPageError = useCallback(
    (
      chatId: string,
      error: { readonly message: string; readonly retryable: boolean } | null,
    ): void =>
      setOlderPageErrorByChat((current) => {
        const known = current[chatId];
        if (
          known?.message === error?.message &&
          known?.retryable === error?.retryable
        )
          return current;
        const next = { ...current };
        if (error === null) delete next[chatId];
        else next[chatId] = error;
        return next;
      }),
    [],
  );
  const noteConversationLoadError = useCallback(
    (chatId: string, message: string | undefined): void =>
      setConversationLoadErrorByChat((current) => {
        if (current[chatId] === message) return current;
        const next = { ...current };
        if (message === undefined) delete next[chatId];
        else next[chatId] = message;
        return next;
      }),
    [],
  );
  const [awaitedChatIds, setAwaitedChatIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const bindingHoldsRef = useRef(new Map<string, number>());
  const holdBinding = useCallback((chatId: string): (() => void) => {
    const holds = bindingHoldsRef.current;
    holds.set(chatId, (holds.get(chatId) ?? 0) + 1);
    setAwaitedChatIds(new Set(holds.keys()));
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const left = (holds.get(chatId) ?? 1) - 1;
      if (left > 0) holds.set(chatId, left);
      else holds.delete(chatId);
      setAwaitedChatIds(new Set(holds.keys()));
    };
  }, []);
  const streamSettlementRevisionByChatRef = useRef(new Map<string, number>());
  const streamActivityRevisionByChatRef = useRef(new Map<string, number>());
  const clearStreamingActivity = useCallback((chatId: string): void => {
    const revisions = streamSettlementRevisionByChatRef.current;
    revisions.set(chatId, (revisions.get(chatId) ?? 0) + 1);
    const debugRevisions = debugActivityRevisionByChatRef.current;
    debugRevisions.set(chatId, (debugRevisions.get(chatId) ?? 0) + 1);
    debugActivityRef.current.set(chatId, {
      ...debugActivityRef.current.get(chatId),
      activeTurnId: undefined,
      streamSettled: true,
    });
    setStreamingActivity((current) => ({
      optimisticPendingChatIds: current.optimisticPendingChatIds.filter(
        (activeChatId) => activeChatId !== chatId,
      ),
      liveMessages: new Map(
        [...current.liveMessages].filter(
          ([, event]) => event.chatId !== chatId,
        ),
      ),
    }));
  }, []);
  const shellStateRef = useRef<RemoteControlSessionShellState | null>(
    initial?.shellState ?? null,
  );
  const readCloudShellState = useCallback(
    (): RemoteControlSessionShellState | null => shellStateRef.current,
    [],
  );
  const isMultiRepoWorktree = useCallback(
    (worktreeLocalId: string): boolean =>
      shellStateRef.current !== null &&
      isCloudMultiRepoWorktree(shellStateRef.current, worktreeLocalId),
    [],
  );
  const pullRequests = useCloudPullRequests({
    enabled: enabled && cloudGitEnabled,
    scopeKey: `${accountKey ?? ''}:${String(authGeneration)}`,
    isMultiRepoWorktree,
    webCore: webCoreRef,
    readShell: readCloudShellState,
  });
  const onPullRequestTurnEnded = pullRequests.onTurnEnded;
  const worktreeChanges = useCloudWorktreeChanges({
    enabled: cloudGitEnabled,
    readShell: readCloudShellState,
    webCoreGit: pullRequests.webCoreGit,
  });
  const {
    refreshAfterTurn: refreshWorktreeChangesAfterTurn,
    refreshWorktreeChanges,
    retainWorktrees: retainWorktreeChanges,
  } = worktreeChanges;
  const [sendError, setSendError] = useState<string | null>(null);
  const sendErrorOwnerRef = useRef<{
    readonly owner: string;
    readonly message: string;
  } | null>(null);
  const reportOwnedSendError = useCallback(
    (message: string, owner?: string): void => {
      sendErrorOwnerRef.current =
        owner === undefined ? null : { owner, message };
      setSendError(message);
    },
    [],
  );
  const clearOwnedSendError = useCallback((owner: string): void => {
    const said = sendErrorOwnerRef.current;
    if (said?.owner !== owner) return;
    sendErrorOwnerRef.current = null;
    setSendError((current) => (current === said.message ? null : current));
  }, []);
  const [modelRoutingNotice, setModelRoutingNotice] =
    useState<CloudModelRoutingNotice | null>(null);
  const [capabilityPruneNotice, setCapabilityPruneNotice] =
    useState<CloudCapabilityPruneNotice | null>(null);
  const noteCapabilityPruned = useCallback(
    (chatId: string, value: unknown): void => {
      const pruned = readCapabilityPruned(value);
      withdrawCloudCapabilities(
        pruned.flatMap((entry) => (entry.ref === undefined ? [] : [entry.ref])),
        cloudCapabilityCatalogWorkspaceId(
          shellStateRef.current?.chatSummaries.find(
            (summary) => summary.chatId === chatId,
          )?.workspaceLocalId,
        ),
      );
      setCapabilityPruneNotice((current) =>
        pruned.length > 0
          ? { chatId, pruned }
          : current?.chatId === chatId
            ? null
            : current,
      );
    },
    [],
  );
  const [continuingChatIds, setContinuingChatIds] = useState<readonly string[]>(
    [],
  );
  const [creditRecovery, setCreditRecovery] =
    useState<CloudCreditRecoveryNotice | null>(null);
  const creditRecoveryChatIdRef = useRef<string | null>(null);
  const creditRecoveryOriginRef = useRef<
    CloudCreditRecoveryNotice['origin'] | null
  >(null);
  const creditRecoveryCommandIdRef = useRef<string | null>(null);
  const creditRecoveryRevisionRef = useRef(0);
  const terminalSessionsRef = useRef<
    Readonly<Record<string, TerminalCloudChat>>
  >({});
  const forkClaimBySourceRef = useRef(new Map<string, string>());
  const forkInFlightByChatRef = useRef(
    new Map<string, Promise<CloudForkTarget>>(),
  );
  const [forkPendingChatIds, setForkPendingChatIds] = useState<
    readonly string[]
  >([]);
  const [reloadNonce, setReloadNonce] = useState(0);
  const reloadRevisionRef = useRef(0);
  const continuedReloadRevisionByChatRef = useRef(new Map<string, number>());
  const continuedChatSummaryByChatRef = useRef(
    new Map<string, CloudChatSummary>(),
  );
  const [transcriptEpochByChat, setTranscriptEpochByChat] = useState<
    Readonly<Record<string, number>>
  >({});
  const replaceConversationTranscript = useCallback((chatId: string): void => {
    setTranscriptEpochByChat((current) => ({
      ...current,
      [chatId]: (current[chatId] ?? 0) + 1,
    }));
  }, []);
  const firstMessageHistoryReloadsRef = useRef(new Map<string, number>());
  useEffect(() => {
    firstMessageHistoryReloadsRef.current.clear();
    firstSendChatIdsRef.current.clear();
  }, [accountKey, authGeneration]);
  const modelByChatRef = useRef(new Map<string, string>());
  const modelMutationRevisionRef = useRef(0);
  const confirmedModelMutationsRef = useRef(
    new Map<string, ConfirmedModelMutation>(),
  );
  const usageMutationRevisionRef = useRef(0);
  const confirmedUsageMutationsRef = useRef(
    new Map<number, ConfirmedUsageMutation>(),
  );
  const shellEntityMutationRevisionRef = useRef(0);
  const confirmedShellEntityMutationsRef = useRef(
    new Map<string, ConfirmedShellEntityMutation>(),
  );
  const catalogChatSources = useCallback((): ReadonlyMap<
    string,
    CloudChatCatalogSource
  > => {
    const transcripts = latestBootstrapRef.current;
    const createdSinceBootstrap = [
      ...confirmedShellEntityMutationsRef.current.values(),
    ].flatMap((mutation) =>
      mutation.kind === 'chat'
        ? [mutation.chat]
        : mutation.kind === 'workspace'
          ? mutation.workspace.chats
          : [],
    );
    const sources = new Map<string, CloudChatCatalogSource>();
    for (const chat of [
      ...createdSinceBootstrap,
      ...bootstrapWorkspacesRef.current.flatMap((workspace) => workspace.chats),
    ]) {
      const chatId = cloudChatLocalId(chat.externalId);
      if (
        modelByChatRef.current.has(chatId) ||
        confirmedModelMutationsRef.current.has(chatId)
      ) {
        continue;
      }
      const harness =
        transcripts?.executionHarnessBindingsByChat[chat.externalId]?.harness;
      sources.set(chatId, {
        modelDefinitionId: chat.modelDefinitionId,
        ...(harness === undefined ? {} : { executionHarness: harness }),
        messages: transcripts?.messagesByChat[chat.externalId] ?? [],
      });
    }
    return sources;
  }, []);
  const thinkingByChatRef = useRef(new Map<string, ThinkingUpdate>());
  const fastModeByChatRef = useRef(new Map<string, boolean>());
  const sharedRecipientChatIdsRef = useRef(new Set<string>());
  const thinkingMutationRevisionByChatRef = useRef(new Map<string, number>());
  const fastModeMutationRevisionByChatRef = useRef(new Map<string, number>());
  const policyFallbackModelRef = useRef<string | undefined>(
    initial?.policyFallbackModelId,
  );
  const capabilitySavesRef = useRef(new Map<string, Promise<void>>());
  const chatOperationsRef = useRef(new Map<string, Promise<void>>());
  const followUpQueueRef = useRef<BrowserCloudFollowUpQueue | null>(null);
  const chatLeaseRef = useRef<BrowserCloudChatLease | null>(null);
  const leaseRefreshTimersRef = useRef(
    new Map<string, ReturnType<typeof setInterval>>(),
  );
  const directDispatchPayloadsRef = useRef(new WeakSet<object>());
  const forceTerminalWaitersRef = useRef(
    new Map<string, (error?: Error) => void>(),
  );
  const pendingQueueDrainsRef = useRef(new Set<string>());
  const terminalStatusRequestsRef = useRef(new Map<string, AbortController>());
  const agentSessionByChatRef = useRef(new Map<string, string>());
  const unmountedRef = useRef(false);
  const activeArchivesRef = useRef(new Map<string, ActiveArchive>());
  const [queuedCreditHolds, setQueuedCreditHolds] = useState<
    readonly QueuedCreditHoldState[]
  >([]);
  const queuedCreditHoldsRef = useRef<readonly QueuedCreditHoldState[]>([]);
  const queuedCreditHoldRevisionRef = useRef(0);
  const writeQueuedCreditHolds = useCallback(
    (
      update: (
        holds: readonly QueuedCreditHoldState[],
      ) => readonly QueuedCreditHoldState[],
    ): void => {
      const next = update(queuedCreditHoldsRef.current);
      if (next === queuedCreditHoldsRef.current) return;
      queuedCreditHoldsRef.current = next;
      setQueuedCreditHolds(next);
    },
    [],
  );
  const holdQueuedCredits = useCallback(
    (chatId: string): void => {
      queuedCreditHoldRevisionRef.current += 1;
      const hold: QueuedCreditHoldState = {
        chatId,
        revision: queuedCreditHoldRevisionRef.current,
      };
      writeQueuedCreditHolds((holds) => [
        ...holds.filter((candidate) => candidate.chatId !== chatId),
        hold,
      ]);
    },
    [writeQueuedCreditHolds],
  );
  const releaseQueuedCreditHold = useCallback(
    (chatId: string, revision?: number): void => {
      writeQueuedCreditHolds((holds) => {
        const next = holds.filter(
          (hold) =>
            hold.chatId !== chatId ||
            (revision !== undefined && hold.revision !== revision),
        );
        return next.length === holds.length ? holds : next;
      });
    },
    [writeQueuedCreditHolds],
  );
  const refreshCreditRecovery = useCallback(
    async (chatId: string): Promise<void> => {
      const revision = creditRecoveryRevisionRef.current;
      const identity = streamIdentityRef.current;
      const holdRevision = queuedCreditHoldsRef.current.find(
        (hold) => hold.chatId === chatId,
      )?.revision;
      const workspace = latestBootstrapRef.current?.workspaces.find(
        (workspace) =>
          workspace.chats.some(
            (chat) =>
              chat.externalId === chatId ||
              cloudChatLocalId(chat.externalId) === chatId,
          ),
      );
      const workspaceExternalId = workspace?.externalId;
      const recovery = await readSendFunding(
        workspaceExternalId
          ? cloudWorkspaceLocalId(workspaceExternalId)
          : undefined,
      );
      if (recovery === null) return;
      const currentWorkspace = latestBootstrapRef.current?.workspaces.find(
        (workspace) =>
          workspace.chats.some(
            (chat) =>
              chat.externalId === chatId ||
              cloudChatLocalId(chat.externalId) === chatId,
          ),
      );
      if (
        unmountedRef.current ||
        streamIdentityRef.current !== identity ||
        currentWorkspace?.externalId !== workspaceExternalId ||
        currentWorkspace?.ownerOrganizationId !==
          workspace?.ownerOrganizationId ||
        (holdRevision !== undefined &&
          !shellStateRef.current?.chatSummaries.some(
            (summary) => summary.chatId === chatId,
          ))
      )
        return;
      if (holdRevision !== undefined && recovery.funded) {
        releaseQueuedCreditHold(chatId, holdRevision);
      }
      if (
        creditRecoveryChatIdRef.current !== chatId ||
        creditRecoveryRevisionRef.current !== revision
      ) {
        return;
      }
      if (recovery.funded) {
        creditRecoveryChatIdRef.current = null;
        creditRecoveryOriginRef.current = null;
        creditRecoveryCommandIdRef.current = null;
        setCreditRecovery(null);
        setSendError((current) =>
          current === INSUFFICIENT_CREDITS_MESSAGE ? null : current,
        );
        return;
      }
      setCreditRecovery((current) =>
        current === null || current.chatId !== chatId
          ? current
          : {
              ...current,
              canPurchase: recovery.canPurchase === true,
              ...(typeof recovery.organizationId === 'string'
                ? { organizationId: recovery.organizationId }
                : {}),
              ownSourcesCanFund: ownSourcesCanFundOf(recovery),
            },
      );
    },
    [releaseQueuedCreditHold],
  );
  const showCreditRecovery = useCallback(
    (
      chatId: string,
      surface: CloudCreditRecoveryNotice['surface'] = 'chat',
      origin: CloudCreditRecoveryNotice['origin'] = 'composer',
      guestDraft?: GuestDraftSnapshot,
      commandId?: string,
      refusal?: unknown,
    ): void => {
      creditRecoveryRevisionRef.current += 1;
      creditRecoveryChatIdRef.current = chatId;
      creditRecoveryOriginRef.current = origin;
      creditRecoveryCommandIdRef.current = commandId ?? null;
      clearSendFundingMemo();
      const refusedWorkspace = latestBootstrapRef.current?.workspaces.find(
        (workspace) =>
          workspace.chats.some(
            (chat) =>
              chat.externalId === chatId ||
              cloudChatLocalId(chat.externalId) === chatId,
          ),
      );
      recordPaidSendAction({
        name: 'paid_send:send_refused',
        payload: takeSendFundingGateVerdict(
          refusedWorkspace === undefined
            ? undefined
            : cloudWorkspaceLocalId(refusedWorkspace.externalId),
          surface === 'new-task' ? 'new_task' : 'follow_up',
        ),
      });
      const ownKeyLimit =
        refusal instanceof CloudRequestError ? refusal.ownKeyLimit : null;
      setCreditRecovery({
        chatId,
        surface,
        origin,
        ...(guestDraft === undefined ? {} : { guestDraft }),
        canPurchase: false,
        ...(ownKeyLimit === null ? {} : { ownKeyLimit }),
      });
      void refreshCreditRecovery(chatId);
    },
    [refreshCreditRecovery],
  );
  const dismissCreditRecovery = useCallback((): void => {
    creditRecoveryRevisionRef.current += 1;
    creditRecoveryChatIdRef.current = null;
    creditRecoveryOriginRef.current = null;
    creditRecoveryCommandIdRef.current = null;
    setCreditRecovery(null);
    setSendError((current) =>
      current === INSUFFICIENT_CREDITS_MESSAGE ? null : current,
    );
  }, []);
  const releaseCreditHold = useCallback(
    (chatId: string, modelId: string): void => {
      const localChatId = toCloudChatLocalId(chatId);
      releaseQueuedCreditHold(localChatId);
      const bound = boundConversationsRef.current.get(localChatId);
      if (bound?.view.binding?.protocolVersion !== 2) return;
      try {
        bound.resource.retargetCreditHeldDeliveries(modelId);
      } catch (error) {
        creditHoldLogger.warn('retarget_credit_held_failed', {
          chatId: localChatId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    },
    [releaseQueuedCreditHold],
  );
  const recheckCreditRecovery = useCallback((): void => {
    const chatIds = new Set(
      queuedCreditHoldsRef.current.map((hold) => hold.chatId),
    );
    const chatId = creditRecoveryChatIdRef.current;
    if (chatId !== null) chatIds.add(chatId);
    for (const held of chatIds) void refreshCreditRecovery(held);
  }, [refreshCreditRecovery]);
  const retargetCreditRecovery = useCallback(
    (commandId: string, chatId: string): void => {
      if (creditRecoveryCommandIdRef.current !== commandId) return;
      creditRecoveryRevisionRef.current += 1;
      creditRecoveryChatIdRef.current = chatId;
      setCreditRecovery((current) =>
        current?.origin === 'create' ? { ...current, chatId } : current,
      );
      void refreshCreditRecovery(chatId);
    },
    [refreshCreditRecovery],
  );

  useEffect(() => {
    if (creditRecovery === null) return;
    const chatId = creditRecovery.chatId;
    const recheck = (): void => {
      if (document.visibilityState !== 'hidden') {
        void refreshCreditRecovery(chatId);
      }
    };
    window.addEventListener('focus', recheck);
    document.addEventListener('visibilitychange', recheck);
    return (): void => {
      window.removeEventListener('focus', recheck);
      document.removeEventListener('visibilitychange', recheck);
    };
  }, [creditRecovery, refreshCreditRecovery]);
  const creditRecoveryChatId = creditRecovery?.chatId;
  useEffect(() => {
    const unattended = queuedCreditHolds.filter(
      (hold) => hold.chatId !== creditRecoveryChatId,
    );
    if (unattended.length === 0) return;
    const recheck = (): void => {
      if (document.visibilityState === 'hidden') return;
      for (const hold of unattended) void refreshCreditRecovery(hold.chatId);
    };
    window.addEventListener('focus', recheck);
    document.addEventListener('visibilitychange', recheck);
    return (): void => {
      window.removeEventListener('focus', recheck);
      document.removeEventListener('visibilitychange', recheck);
    };
  }, [creditRecoveryChatId, queuedCreditHolds, refreshCreditRecovery]);
  useEffect(() => {
    writeQueuedCreditHolds((holds) => (holds.length === 0 ? holds : []));
    if (creditRecoveryOriginRef.current === 'queue') dismissCreditRecovery();
  }, [streamIdentity, writeQueuedCreditHolds, dismissCreditRecovery]);
  useEffect(() => {
    if (baseShellState === null) return;
    const chatIds = new Set(
      baseShellState.chatSummaries.map((summary) => summary.chatId),
    );
    for (const archive of activeArchivesRef.current.values()) {
      if (!archive.confirmed) {
        for (const chat of archive.retired) chatIds.add(chat.chatId);
      }
    }
    if (
      creditRecoveryOriginRef.current === 'queue' &&
      creditRecoveryChatIdRef.current !== null &&
      !chatIds.has(creditRecoveryChatIdRef.current)
    )
      dismissCreditRecovery();
    writeQueuedCreditHolds((holds) => {
      const retained = holds.filter((hold) => chatIds.has(hold.chatId));
      return retained.length === holds.length ? holds : retained;
    });
  }, [baseShellState, writeQueuedCreditHolds, dismissCreditRecovery]);
  const pendingTitleUpgradesRef = useRef(new Map<string, string>());
  const unnamedChatsRef = useRef(new Set<string>());
  const titleRefreshesRef = useRef(new Map<string, AbortController>());
  const cancelTitleRefresh = useCallback((chatId: string): void => {
    titleRefreshesRef.current.get(chatId)?.abort();
    titleRefreshesRef.current.delete(chatId);
    pendingTitleUpgradesRef.current.delete(chatId);
  }, []);
  const reconciledOverviewRef = useRef<ReturnType<typeof setTimeout> | null>(
    null,
  );
  const disarmReconciledOverview = useCallback((): void => {
    if (reconciledOverviewRef.current === null) return;
    clearTimeout(reconciledOverviewRef.current);
    reconciledOverviewRef.current = null;
  }, []);
  const armReconciledOverview = useCallback((): void => {
    disarmReconciledOverview();
    reconciledOverviewRef.current = setTimeout(() => {
      reconciledOverviewRef.current = null;
    }, 0);
  }, [disarmReconciledOverview]);
  const retirementByChatRef = useRef(new Map<string, ChatRetirement>());
  const pendingChatCreatesRef = useRef(new Set<ChatCreate>());
  const markRetirement = useCallback(
    (chatId: string, retired: boolean): void => {
      const generation =
        (retirementByChatRef.current.get(chatId)?.generation ?? 0) + 1;
      retirementByChatRef.current.set(chatId, { generation, retired });
    },
    [],
  );
  const provisioningAbortRef = useRef<AbortController | null>(null);
  const sendCommandRef = useRef<
    | ((
        request: CloudCommandRequest,
      ) => Promise<SubmitBrowserRemoteControlCommandResponse>)
    | null
  >(null);

  const followUpQueue = useCallback((): BrowserCloudFollowUpQueue => {
    followUpQueueRef.current ??= new BrowserCloudFollowUpQueue({
      createId: () => crypto.randomUUID(),
      now: () => Date.now(),
    });
    return followUpQueueRef.current;
  }, []);

  const chatLease = useCallback((): BrowserCloudChatLease | null => {
    if (typeof window === 'undefined') return null;
    if (chatLeaseRef.current !== null) return chatLeaseRef.current;
    try {
      const storage = window.localStorage;
      const ownerStorage = window.sessionStorage;
      let ownerId = ownerStorage.getItem(CLOUD_CHAT_LEASE_OWNER_KEY);
      if (ownerId === null) {
        ownerId = crypto.randomUUID();
        ownerStorage.setItem(CLOUD_CHAT_LEASE_OWNER_KEY, ownerId);
      }
      chatLeaseRef.current = new BrowserCloudChatLease({
        storage,
        ownerId,
        ttlMs: CLOUD_CHAT_LEASE_TTL_MS,
        now: () => Date.now(),
      });
    } catch {
      return null;
    }
    return chatLeaseRef.current;
  }, []);

  const stopLeaseRefresh = useCallback(
    (chatId: string, release: boolean): void => {
      const timer = leaseRefreshTimersRef.current.get(chatId);
      if (timer !== undefined) {
        clearInterval(timer);
        leaseRefreshTimersRef.current.delete(chatId);
      }
      if (release) chatLease()?.release(chatId);
    },
    [chatLease],
  );

  const acquireChatLease = useCallback(
    (chatId: string): boolean => {
      const lease = chatLease();
      if (lease === null) return true;
      const result = lease.acquire(chatId);
      if (!result.acquired) {
        setSendError(CLOUD_CHAT_LEASE_CONFLICT_MESSAGE);
        return false;
      }
      if (!leaseRefreshTimersRef.current.has(chatId)) {
        leaseRefreshTimersRef.current.set(
          chatId,
          setInterval(() => {
            if (!lease.refresh(chatId)) {
              stopLeaseRefresh(chatId, false);
              setSendError(CLOUD_CHAT_LEASE_CONFLICT_MESSAGE);
            }
          }, CLOUD_CHAT_LEASE_REFRESH_MS),
        );
      }
      return true;
    },
    [chatLease, stopLeaseRefresh],
  );
  const capabilityStateVersionRef = useRef(new Map<string, number>());
  const [completedCommandIds, setCompletedCommandIds] = useState<string[]>([]);
  const workspaceCreateClaimRef = useRef<{
    readonly name: string;
    readonly blueprintSeedKey: string;
    readonly ownerKey: string;
    readonly externalId: string;
  } | null>(null);
  const recordCompletedCommand = useCallback((commandId: string): void => {
    setCompletedCommandIds((prev) => [...prev.slice(-49), commandId]);
  }, []);
  const [failedCommandErrors, setFailedCommandErrors] = useState<
    Readonly<Record<string, string>>
  >({});
  const recordFailedCommand = useCallback(
    (commandId: string, message: string): void => {
      setFailedCommandErrors((prev) => ({
        ...Object.fromEntries(Object.entries(prev).slice(-49)),
        [commandId]: message,
      }));
    },
    [],
  );
  const [createdWorkspaceExecution, setCreatedWorkspaceExecution] = useState<
    Readonly<Record<string, CloudWorkspaceExecutionSummary | null>>
  >({});
  const workspaceExecutionRef = useRef<
    ReadonlyMap<string, CloudWorkspaceExecutionSummary | null>
  >(new Map());
  const recordWorkspaceExecution = useCallback(
    (
      workspaceExternalId: string,
      execution: CloudWorkspaceExecutionSummary | null,
    ): void => {
      const localId = cloudWorkspaceLocalId(workspaceExternalId);
      workspaceExecutionRef.current = new Map(
        workspaceExecutionRef.current,
      ).set(localId, execution);
      setCreatedWorkspaceExecution((current) => ({
        ...current,
        [localId]: execution,
      }));
    },
    [],
  );

  const accountKeyRef = useRef(accountKey);
  // eslint-disable-next-line react-hooks/refs -- callbacks read the latest value
  accountKeyRef.current = accountKey;
  const terminalRuntimeRef = useRef(terminalRuntime);
  // eslint-disable-next-line react-hooks/refs -- callbacks read the latest value
  terminalRuntimeRef.current = terminalRuntime;

  const applyShellState = useCallback(
    (next: RemoteControlSessionShellState | null): void => {
      const heldRefusals = new Map(
        (shellStateRef.current?.worktrees ?? [])
          .filter(
            (row) =>
              row.cloudFirstMessage?.error?.code ===
                INSUFFICIENT_CREDITS_CODE ||
              row.cloudFirstMessage?.error?.code === 'model-key-missing',
          )
          .map((row) => [row.localId, row.cloudFirstMessage] as const),
      );
      if (next !== null && heldRefusals.size > 0) {
        next = {
          ...next,
          worktrees: next.worktrees.map((row) => {
            const previous = heldRefusals.get(row.localId);
            return (row.cloudFirstMessage?.status === 'held' ||
              row.cloudFirstMessage?.status === 'sending') &&
              row.cloudFirstMessage.error === null &&
              previous?.chatId === row.cloudFirstMessage.chatId
              ? {
                  ...row,
                  cloudFirstMessage: {
                    ...row.cloudFirstMessage,
                    error: previous.error,
                  },
                }
              : row;
          }),
        };
      }
      const migrationAccountKey = accountKeyRef.current;
      if (next !== null && migrationAccountKey) {
        const before =
          shellStateRef.current === null
            ? null
            : new Map(
                shellStateRef.current.worktrees.map(
                  (row) => [row.localId, row.workspaceLocalId] as const,
                ),
              );
        const scope = {
          accountKey: migrationAccountKey,
          sessionId: CHAT_SHELL_SESSION_ID,
        };
        for (const move of movedCloudWorktrees(scope, before, next.worktrees)) {
          discardMovedCloudWorktreeClientState({ ...scope, ...move });
          void terminalRuntimeRef.current
            ?.purgeWorktrees([move.worktreeLocalId])
            .catch(() => {});
        }
      }
      // eslint-disable-next-line react-hooks/immutability -- the ref mirrors the state set below
      shellStateRef.current = next;
      setBaseShellState(next);
    },
    [],
  );

  const awaitChatForks = useCallback(
    async (chatIds: readonly string[]): Promise<void> => {
      await Promise.allSettled(
        chatIds
          .map((chatId) => forkInFlightByChatRef.current.get(chatId))
          .filter(
            (fork): fork is Promise<CloudForkTarget> => fork !== undefined,
          ),
      );
    },
    [],
  );

  const patchShellState = useCallback(
    (
      patch: (
        state: RemoteControlSessionShellState,
      ) => RemoteControlSessionShellState,
    ): boolean => {
      const current = shellStateRef.current;
      if (!current) return false;
      const next = reapplyConversationQueueProjection(
        patch(current),
        boundConversationsRef.current,
        followUpQueue(),
        (clientRequestId) => v2UserMessageIdsRef.current.get(clientRequestId),
      );
      applyShellState(next);
      return true;
    },
    [applyShellState, followUpQueue],
  );
  const worktreeRevisionFloorRef = useRef(new Map<string, number>());
  const worktreeLifecycleRef = useRef<Pick<
    CloudWorktreeLifecycleState,
    | 'archiveRepositoryWorktree'
    | 'observeWorktree'
    | 'noteProjectArchiveRefusal'
    | 'lifecycle'
    | 'readWorktree'
  > | null>(null);
  const worktreeCreationControlRef = useRef<CloudWorktreeCreationControl>({
    follow: () => undefined,
    abandon: () => undefined,
    holds: () => false,
  });

  const patchWorktreeRow = useCallback(
    (worktree: CloudWorktreeSummaryDto): boolean => {
      const worktreeLocalId = cloudWorktreeLocalId(worktree.externalId);
      const workspaceLocalId = cloudWorkspaceLocalId(worktree.workspaceId);
      const projectedRevision = shellStateRef.current?.worktrees.find(
        (row) =>
          row.localId === worktreeLocalId &&
          row.workspaceLocalId === workspaceLocalId,
      )?.cloudWorktreeRevision;
      if (
        projectedRevision !== undefined &&
        worktree.revision < projectedRevision
      ) {
        return true;
      }
      const floors = worktreeRevisionFloorRef.current;
      const floor = floors.get(worktree.externalId);
      if (floor !== undefined && worktree.revision <= floor) {
        return shellStateRef.current !== null;
      }
      worktreeLifecycleRef.current?.observeWorktree(worktree);
      const removedKey = archiveTombstoneKey({
        kind: 'archived-worktree',
        worktreeLocalId,
        mode: 'archive',
      });
      if (
        worktree.lifecycle === 'active' &&
        activeArchivesRef.current.get(removedKey)?.confirmed === false
      ) {
        return shellStateRef.current !== null;
      }
      floors.set(worktree.externalId, worktree.revision);
      const mutations = confirmedShellEntityMutationsRef.current;
      const worktreeKey = `worktree:${worktree.externalId}`;
      const projectKey = archiveTombstoneKey({
        kind: 'archived-workspace',
        workspaceLocalId,
        mode: 'archive',
      });
      const revision = shellEntityMutationRevisionRef.current + 1;
      shellEntityMutationRevisionRef.current = revision;
      if (worktree.lifecycle !== 'active') {
        mutations.delete(worktreeKey);
        mutations.set(removedKey, {
          kind: 'archived-worktree',
          worktreeLocalId,
          mode: worktree.lifecycle === 'archived' ? 'archive' : 'delete',
          revision,
        });
      } else {
        mutations.delete(removedKey);
        if (!mutations.has(projectKey)) {
          mutations.set(worktreeKey, { revision, kind: 'worktree', worktree });
        }
      }
      return patchShellState((state) => {
        const catalog = state.availableModels ?? [];
        let next = patchShellStateWithWorktree(
          state,
          worktree.workspaceId,
          worktree,
          undefined,
          catalog,
        );
        for (const key of [removedKey, projectKey]) {
          const tombstone = mutations.get(key);
          if (tombstone !== undefined && isArchiveTombstone(tombstone)) {
            next = applyArchiveTombstone(next, tombstone, catalog);
          }
        }
        return next;
      });
    },
    [patchShellState],
  );

  const clientRef = useRef<CloudCanopyClient | null>(null);
  const boundConversationsRef = useRef(new Map<string, BoundConversation>());
  const retryConversation = useCallback((chatId: string): void => {
    boundConversationsRef.current.get(chatId)?.resource.retrySnapshot?.();
  }, []);
  const retryOlderPage = useCallback((chatId: string): void => {
    void boundConversationsRef.current.get(chatId)?.resource.loadOlder();
  }, []);
  const dismissOlderPageError = useCallback((chatId: string): void => {
    boundConversationsRef.current
      .get(chatId)
      ?.resource.dismissOlderPageError?.();
  }, []);
  const shownRouteChatId =
    routeChatId === undefined ? undefined : cloudChatLocalId(routeChatId);
  useEffect(
    () => () => {
      if (shownRouteChatId !== undefined)
        dismissOlderPageError(shownRouteChatId);
    },
    [dismissOlderPageError, shownRouteChatId],
  );
  const bindingWaitersRef = useRef(
    new Map<string, Set<(binding: BoundConversation | Error) => void>>(),
  );
  const v2UserMessageIdsRef = useRef(new Map<string, string>());
  const viewerAuthoredRequestIdsRef = useRef(new Set<string>());
  useEffect(() => {
    const authoredRequestIds = viewerAuthoredRequestIdsRef.current;
    authoredRequestIds.clear();
    return () => authoredRequestIds.clear();
  }, [accountKey, authGeneration]);
  useEffect(
    () => clearCloudCapabilityWithdrawals,
    [accountKey, authGeneration],
  );
  useCloudSubagentStoreAccountScope(accountKey, authGeneration);
  const v2ProvisionalKeysRef = useRef(new Map<string, string>());
  const v2SideEffectMapperStatesRef = useRef(new Map<string, MapperState>());
  const v2FailureTracker = useMemo(
    () => createConversationV2FailureTracker(),
    [],
  );
  useEffect(
    () =>
      conversationV2SendRefusals.handleRecovered((chatId, refusal) => {
        const bound = boundConversationsRef.current.get(chatId);
        const entry = bound?.resource
          .getSnapshot()
          .localDeliveries.find(
            (candidate) =>
              candidate.clientRequestId === refusal.clientRequestId,
          );
        if (bound === undefined || entry === undefined) return 'not-ready';
        if (!isRecoveredAttempt(refusal, entry)) return 'not-refused';
        try {
          bound.resource.cancelDelivery(refusal.clientRequestId);
          return 'withdrawn';
        } catch {
          return 'not-ready';
        }
      }),
    [],
  );
  const v2RecoveryTargetsRef = useRef(
    new Map<
      string,
      {
        readonly origin: CloudCreditRecoveryNotice['origin'];
        readonly draft: GuestDraftSnapshot;
      }
    >(),
  );

  const awaitConversationBinding = useCallback(
    (chatId: string): Promise<BoundConversation> => {
      const current = boundConversationsRef.current.get(chatId);
      if (current?.view.hostStatus === 'ready') return Promise.resolve(current);
      if (current?.view.hostStatus === 'error') {
        return current.resource.rediscover().then(() => {
          const refreshed = boundConversationsRef.current.get(chatId);
          if (refreshed === current) {
            current.view = current.resource.getSnapshot();
          }
          if (refreshed?.view.hostStatus === 'ready') {
            setSendError(null);
            return refreshed;
          }
          throw new Error(
            refreshed?.view.error ?? 'The conversation is unavailable.',
          );
        });
      }
      if (current?.view.hostStatus === 'revoked') {
        return Promise.reject(
          new Error(current.view.error ?? 'The conversation is unavailable.'),
        );
      }
      return new Promise<BoundConversation>((resolve, reject) => {
        const waiters = bindingWaitersRef.current.get(chatId) ?? new Set();
        const release = holdBinding(chatId);
        const finish = (result: BoundConversation | Error): void => {
          clearTimeout(timeout);
          release();
          waiters.delete(finish);
          if (waiters.size === 0) bindingWaitersRef.current.delete(chatId);
          if (result instanceof Error) reject(result);
          else resolve(result);
        };
        const timeout = setTimeout(
          () =>
            finish(
              new Error('The conversation is still connecting. Try again.'),
            ),
          CONVERSATION_CONNECT_WAIT_MS,
        );
        waiters.add(finish);
        bindingWaitersRef.current.set(chatId, waiters);
      });
    },
    [holdBinding],
  );

  const publishFollowUpQueue = useCallback(
    (chatId: string): void => {
      const queuedMessages = followUpQueue().project(chatId);
      patchShellState((state) =>
        patchShellStateWithQueuedMessages(state, chatId, queuedMessages),
      );
    },
    [followUpQueue, patchShellState],
  );

  const rebuildGateRef = useRef<{
    readonly promise: Promise<void>;
    readonly release: () => void;
  } | null>(null);

  const awaitRebuild = useCallback(async (): Promise<void> => {
    const gate = rebuildGateRef.current;
    if (!gate) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      gate.promise,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, REBUILD_GATE_TIMEOUT_MS);
      }),
    ]);
    if (timer !== undefined) clearTimeout(timer);
  }, []);

  const runQueueDrain = useCallback(
    async (
      chatId: string,
      entryId?: string,
      cancelCurrent = false,
    ): Promise<void> => {
      await awaitRebuild();
      if (queuedCreditHoldsRef.current.some((hold) => hold.chatId === chatId))
        return;
      const projection = shellStateRef.current;
      if (
        projection !== null &&
        !projection.chatSummaries.some((summary) => summary.chatId === chatId)
      ) {
        return;
      }
      const queue = followUpQueue();
      const draining: BrowserCloudQueueDrain | null = queue.beginDrain(
        chatId,
        entryId,
      );
      if (draining === null) return;
      publishFollowUpQueue(chatId);
      const sendCommand = sendCommandRef.current;
      if (sendCommand === null) {
        queue.restoreDrain(chatId, draining.entry.id);
        pendingQueueDrainsRef.current.add(chatId);
        publishFollowUpQueue(chatId);
        return;
      }
      const payload = draining.entry.payload;
      let forceTerminalFinish: ((error?: Error) => void) | undefined;
      try {
        if (cancelCurrent) {
          if (!acquireChatLease(chatId)) {
            throw new Error(CLOUD_CHAT_LEASE_CONFLICT_MESSAGE);
          }
          if (clientRef.current?.isTurnActive(chatId) === true) {
            const terminalPromise = new Promise<Error | undefined>(
              (resolve) => {
                const finish = (error?: Error): void => {
                  if (forceTerminalWaitersRef.current.get(chatId) !== finish) {
                    return;
                  }
                  forceTerminalWaitersRef.current.delete(chatId);
                  clearTimeout(timer);
                  resolve(error);
                };
                const timer = setTimeout(
                  () => finish(new Error(CLOUD_FORCE_TERMINAL_TIMEOUT_MESSAGE)),
                  CLOUD_FORCE_TERMINAL_TIMEOUT_MS,
                );
                forceTerminalFinish = finish;
                forceTerminalWaitersRef.current.set(chatId, finish);
              },
            );
            const cancelController = new AbortController();
            const cancelPromise = fetchJson<{ status: string }>(
              `/cloud/chats/${encodeURIComponent(
                cloudExternalIdOf(chatId),
              )}/cancel`,
              { method: 'POST', signal: cancelController.signal },
            ).then(
              () => ({ kind: 'cancel' as const, error: undefined }),
              () => ({
                kind: 'cancel' as const,
                error: new Error(CLOUD_CANCEL_FAILED),
              }),
            );
            const first = await Promise.race([
              cancelPromise,
              terminalPromise.then((error) => ({
                kind: 'terminal' as const,
                error,
              })),
            ]);
            if (first.kind === 'terminal') {
              cancelController.abort();
              if (first.error !== undefined) throw first.error;
            } else {
              if (first.error !== undefined) {
                if (clientRef.current?.isTurnActive(chatId) === true) {
                  throw first.error;
                }
                if (!unmountedRef.current) setSendError(null);
              }
              const terminalError = await terminalPromise;
              if (terminalError !== undefined) throw terminalError;
            }
          }
        }
        directDispatchPayloadsRef.current.add(payload);
        const sent = await sendCommand({
          type: 'portal.chat.send',
          target: {
            workspaceLocalId: payload.projectId,
            worktreeLocalId: payload.worktreeId,
          },
          payload,
        });
        if (sent.error !== undefined) throw new Error(sent.error);
        queue.completeDrain(chatId, draining.entry.id);
        const sentRequestId = cloudSubmissionTiming(payload)?.requestId;
        if (accountKey && sentRequestId !== undefined)
          forgetHeldFollowUp(accountKey, sentRequestId);
      } catch (error) {
        if (
          forceTerminalFinish !== undefined &&
          forceTerminalWaitersRef.current.get(chatId) === forceTerminalFinish
        ) {
          forceTerminalFinish();
        }
        queue.restoreDrain(chatId, draining.entry.id);
        if (cancelCurrent && clientRef.current?.isTurnActive(chatId) !== true) {
          stopLeaseRefresh(chatId, true);
        }
        if (
          !unmountedRef.current &&
          !(error instanceof InsufficientCreditsSendError)
        ) {
          setSendError(
            error instanceof Error
              ? error.message
              : 'The cloud message failed.',
          );
        }
        if (cancelCurrent) throw error;
      } finally {
        directDispatchPayloadsRef.current.delete(payload);
        if (!unmountedRef.current) publishFollowUpQueue(chatId);
      }
    },
    [
      accountKey,
      acquireChatLease,
      awaitRebuild,
      followUpQueue,
      publishFollowUpQueue,
      stopLeaseRefresh,
    ],
  );

  const restoredHeldFollowUpsRef = useRef(new Set<string>());
  useEffect(() => {
    restoredHeldFollowUpsRef.current.clear();
  }, [streamIdentity]);
  useEffect(() => {
    if (!accountKey || accountBootstrapShell === null) return;
    const chatIds = new Set(
      accountBootstrapShell.workspaces.flatMap((workspace) =>
        workspace.chats.map((chat) => cloudChatLocalId(chat.externalId)),
      ),
    );
    const restoredChatIds = new Set<string>();
    for (const row of listHeldFollowUps(accountKey)) {
      if (!chatIds.has(row.chatId)) continue;
      const restoreKey = `${accountKey}:${row.requestId}`;
      if (!restoredHeldFollowUpsRef.current.has(restoreKey)) {
        restoredHeldFollowUpsRef.current.add(restoreKey);
        if (row.refusalCode !== 'model_policy_blocked')
          restoredChatIds.add(row.chatId);
      }
      followUpQueue().holdForRetry(row.chatId, row.payload, {
        startedAt: performance.now(),
        requestId: row.requestId,
        scenario: 'send',
      });
      publishFollowUpQueue(row.chatId);
    }
    for (const chatId of restoredChatIds) {
      holdQueuedCredits(chatId);
      void refreshCreditRecovery(chatId);
    }
  }, [
    accountKey,
    accountBootstrapShell,
    followUpQueue,
    holdQueuedCredits,
    publishFollowUpQueue,
    refreshCreditRecovery,
  ]);

  const syncHeldFollowUp = useCallback(
    (
      chatId: string,
      entry: BrowserCloudQueueEntry | undefined,
      removed: boolean,
    ): void => {
      const requestId =
        entry === undefined
          ? undefined
          : cloudSubmissionTiming(entry.payload)?.requestId;
      if (!accountKey || entry?.heldForRetry !== true || !requestId) return;
      if (removed) forgetHeldFollowUp(accountKey, requestId);
      else
        saveHeldFollowUp({
          accountKey,
          chatId,
          requestId,
          payload: entry.payload,
          refusalCode: listHeldFollowUps(accountKey).find(
            (row) => row.requestId === requestId,
          )?.refusalCode,
        });
    },
    [accountKey],
  );

  const cancelQueuedMessage = useCallback(
    async (args: {
      readonly chatId: string;
      readonly entryId: string;
    }): Promise<void> => {
      const chatId = toCloudChatLocalId(args.chatId);
      const releaseIfCleared = (): void => {
        const rows = shellStateRef.current?.chatSummaries.find(
          (summary) => summary.chatId === chatId,
        )?.queuedMessages;
        if (!rows?.some((row) => row.id !== args.entryId)) {
          releaseQueuedCreditHold(chatId);
          if (
            creditRecoveryChatIdRef.current === chatId &&
            creditRecoveryOriginRef.current === 'queue'
          )
            dismissCreditRecovery();
        }
      };
      const bound = boundConversationsRef.current.get(chatId);
      if (bound?.view.binding?.protocolVersion === 2) {
        try {
          await bound.queue.cancel(args.entryId);
          releaseIfCleared();
        } catch (error) {
          reportQueueCommandFailure(error, 'cancel', setSendError);
        }
        return;
      }
      const queue = followUpQueue();
      const wasHead = queue.isHead(chatId, args.entryId);
      const cancelled = queue.find(chatId, args.entryId);
      if (!queue.cancel(chatId, args.entryId)) return;
      syncHeldFollowUp(chatId, cancelled, true);
      releaseIfCleared();
      publishFollowUpQueue(chatId);
      if (wasHead && clientRef.current?.isTurnActive(chatId) !== true) {
        await runQueueDrain(chatId);
      }
    },
    [
      dismissCreditRecovery,
      followUpQueue,
      publishFollowUpQueue,
      releaseQueuedCreditHold,
      runQueueDrain,
      syncHeldFollowUp,
    ],
  );

  const editQueuedMessage = useCallback(
    async (args: {
      readonly chatId: string;
      readonly entryId: string;
      readonly text: string;
    }): Promise<void> => {
      const chatId = toCloudChatLocalId(args.chatId);
      const bound = boundConversationsRef.current.get(chatId);
      if (bound?.view.binding?.protocolVersion === 2) {
        try {
          await bound.queue.edit(args.entryId, args.text);
          if (
            !unmountedRef.current &&
            boundConversationsRef.current.get(chatId) === bound
          ) {
            setSendError((current) =>
              current === EDIT_HOLD_LOST_NOTICE ? null : current,
            );
          }
        } catch (error) {
          if (
            !unmountedRef.current &&
            boundConversationsRef.current.get(chatId) === bound
          ) {
            reportQueueCommandFailure(error, 'edit', setSendError);
          }
          throw error;
        }
        return;
      }
      const queue = followUpQueue();
      const wasHead = queue.isHead(chatId, args.entryId);
      if (!queue.edit(chatId, args.entryId, args.text))
        throw new Error('This message is no longer available to edit.');
      syncHeldFollowUp(chatId, queue.find(chatId, args.entryId), false);
      publishFollowUpQueue(chatId);
      if (wasHead && clientRef.current?.isTurnActive(chatId) !== true) {
        await runQueueDrain(chatId);
      }
    },
    [followUpQueue, publishFollowUpQueue, runQueueDrain, syncHeldFollowUp],
  );

  const setQueuedMessageEditLock = useCallback(
    async (args: {
      readonly chatId: string;
      readonly entryId: string;
      readonly locked: boolean;
    }): Promise<void> => {
      const chatId = toCloudChatLocalId(args.chatId);
      const bound = boundConversationsRef.current.get(chatId);
      if (bound?.view.binding?.protocolVersion === 2) {
        try {
          if (
            args.locked &&
            !projectConversationV2QueuedMessages(bound.view).some(
              (row) => row.id === args.entryId,
            )
          ) {
            throw new Error('This message is no longer available to edit.');
          }
          await bound.queue.setEditLock(args.entryId, args.locked);
        } catch (error) {
          if (
            !unmountedRef.current &&
            boundConversationsRef.current.get(chatId) === bound
          ) {
            setSendError(
              error instanceof Error
                ? error.message
                : 'This message is no longer available to edit.',
            );
          }
          throw error;
        }
        return;
      }
      const queue = followUpQueue();
      const wasHead = queue.isHead(chatId, args.entryId);
      if (
        (args.locked && queue.find(chatId, args.entryId)?.editLocked) ||
        !queue.setEditLock(chatId, args.entryId, args.locked)
      ) {
        if (args.locked)
          throw new Error('This message is no longer available to edit.');
        return;
      }
      publishFollowUpQueue(chatId);
      if (
        wasHead &&
        !args.locked &&
        clientRef.current?.isTurnActive(chatId) !== true
      ) {
        await runQueueDrain(chatId);
      }
    },
    [followUpQueue, publishFollowUpQueue, runQueueDrain],
  );

  const forceQueuedMessage = useCallback(
    async (args: {
      readonly chatId: string;
      readonly entryId: string;
    }): Promise<void> => {
      const chatId = toCloudChatLocalId(args.chatId);
      if (queuedCreditHoldsRef.current.some((hold) => hold.chatId === chatId)) {
        void refreshCreditRecovery(chatId);
        return;
      }
      const bound = boundConversationsRef.current.get(chatId);
      if (bound?.view.binding?.protocolVersion === 2) {
        try {
          const result = await bound.queue.force(args.entryId);
          if (result.kind !== 'submitted') {
            setSendError(
              result.kind === 'stale-interrupt'
                ? 'The active turn changed before it could be stopped. Try again.'
                : 'The active execution is still loading. Try again.',
            );
          }
        } catch (error) {
          reportQueueCommandFailure(error, 'force', setSendError);
        }
        return;
      }
      await runQueueDrain(
        chatId,
        args.entryId,
        clientRef.current?.isTurnActive(chatId) === true,
      ).catch(() => undefined);
    },
    [refreshCreditRecovery, runQueueDrain],
  );

  const applyChatReadWorktree = useCallback(
    (value: unknown): void => {
      if (value === undefined) return;
      const worktree = readWorktreeSummary(value);
      if (worktree !== null) patchWorktreeRow(worktree);
    },
    [patchWorktreeRow],
  );

  const collectTitleUpgrade = useCallback(
    (chatId: string, chatExternalId: string): void => {
      let expectedTitle = pendingTitleUpgradesRef.current.get(chatId);
      if (expectedTitle === undefined || titleRefreshesRef.current.has(chatId))
        return;
      const controller = new AbortController();
      titleRefreshesRef.current.set(chatId, controller);
      const deadline = setTimeout(() => controller.abort(), 100_000);
      const isCurrent = (): boolean =>
        !unmountedRef.current &&
        !controller.signal.aborted &&
        titleRefreshesRef.current.get(chatId) === controller &&
        pendingTitleUpgradesRef.current.get(chatId) === expectedTitle &&
        shellStateRef.current?.chatSummaries.find(
          (summary) => summary.chatId === chatId,
        )?.title === expectedTitle;
      const run = async (): Promise<void> => {
        for (const delay of BACKGROUND_READ_DELAYS_MS) {
          if (!isCurrent()) return;
          if (delay > 0)
            await new Promise<void>((resolve) => {
              const finish = (): void => {
                clearTimeout(timer);
                controller.signal.removeEventListener('abort', finish);
                resolve();
              };
              const timer = setTimeout(finish, delay);
              controller.signal.addEventListener('abort', finish, {
                once: true,
              });
            });
          if (!isCurrent()) return;
          let chat: CloudChatSummary;
          let worktree: unknown;
          try {
            ({ chat, worktree } = await fetchJson<{
              chat: CloudChatSummary;
              worktree?: unknown;
            }>(`/cloud/chats/${encodeURIComponent(chatExternalId)}`, {
              signal: controller.signal,
            }));
          } catch (error) {
            if (
              error instanceof CloudRequestError &&
              [401, 403, 404].includes(error.status)
            )
              return;
            continue;
          }
          if (!isCurrent()) return;
          applyChatReadWorktree(worktree);
          const current = shellStateRef.current?.chatSummaries.find(
            (summary) => summary.chatId === chatId,
          );
          if (current?.title !== expectedTitle) return;
          if (chat.title === null || chat.title === expectedTitle) continue;
          const nextTitle = chat.title;
          patchShellState((state) =>
            patchShellStateWithChatTitle(
              state,
              chatId,
              nextTitle,
              state.availableModels ?? [],
            ),
          );
          expectedTitle = nextTitle;
          pendingTitleUpgradesRef.current.set(chatId, nextTitle);
        }
      };
      void run()
        .catch(() => undefined)
        .finally(() => {
          clearTimeout(deadline);
          if (titleRefreshesRef.current.get(chatId) === controller) {
            titleRefreshesRef.current.delete(chatId);
            pendingTitleUpgradesRef.current.delete(chatId);
          }
        });
    },
    [applyChatReadWorktree, patchShellState],
  );

  const pendingWorktreeUpgradesRef = useRef(new Map<string, string>());
  const worktreeRefreshesRef = useRef(new Map<string, AbortController>());
  const cancelWorktreeRefresh = useCallback((chatId: string): void => {
    worktreeRefreshesRef.current.get(chatId)?.abort();
    worktreeRefreshesRef.current.delete(chatId);
    pendingWorktreeUpgradesRef.current.delete(chatId);
  }, []);
  const worktreeBranchOfChat = useCallback(
    (chatId: string): string | undefined => {
      const state = shellStateRef.current;
      const worktreeLocalId = state?.chatSummaries.find(
        (summary) => summary.chatId === chatId,
      )?.worktreeLocalId;
      return state?.worktrees.find(
        (worktree) => worktree.localId === worktreeLocalId,
      )?.branch;
    },
    [],
  );
  const armWorktreeUpgrade = useCallback(
    (chatId: string): void => {
      const branch = worktreeBranchOfChat(chatId);
      if (branch !== undefined) {
        pendingWorktreeUpgradesRef.current.set(chatId, branch);
      }
    },
    [worktreeBranchOfChat],
  );
  const collectWorktreeUpgrade = useCallback(
    (chatId: string): void => {
      const armedBranch = pendingWorktreeUpgradesRef.current.get(chatId);
      if (armedBranch === undefined || worktreeRefreshesRef.current.has(chatId))
        return;
      const controller = new AbortController();
      worktreeRefreshesRef.current.set(chatId, controller);
      const deadline = setTimeout(() => controller.abort(), 100_000);
      const isCurrent = (): boolean =>
        !unmountedRef.current &&
        !controller.signal.aborted &&
        worktreeRefreshesRef.current.get(chatId) === controller &&
        worktreeBranchOfChat(chatId) === armedBranch;
      const run = async (): Promise<void> => {
        for (const delay of BACKGROUND_READ_DELAYS_MS) {
          if (!isCurrent()) return;
          if (!(await waitForDelay(delay, controller.signal))) return;
          if (!isCurrent()) return;
          if (titleRefreshesRef.current.has(chatId)) continue;
          let worktree: unknown;
          const webCore = webCoreUnlessRefused(webCoreRef.current);
          const worktreeLocalId = shellStateRef.current?.chatSummaries.find(
            (summary) => summary.chatId === chatId,
          )?.worktreeLocalId;
          try {
            if (webCore !== null && worktreeLocalId !== undefined) {
              const body = await requestWorktreeRead(
                webCore,
                cloudExternalIdOf(worktreeLocalId),
                controller.signal,
              );
              worktree = isRecord(body) ? body.worktree : undefined;
            } else {
              ({ worktree } = await fetchJson<{ worktree?: unknown }>(
                `/cloud/chats/${encodeURIComponent(cloudExternalIdOf(chatId))}`,
                { signal: controller.signal },
              ));
            }
          } catch (error) {
            if (
              error instanceof CloudRequestError &&
              [401, 403, 404].includes(error.status)
            )
              return;
            continue;
          }
          if (!isCurrent()) return;
          applyChatReadWorktree(worktree);
        }
      };
      void run()
        .catch(() => undefined)
        .finally(() => {
          clearTimeout(deadline);
          if (worktreeRefreshesRef.current.get(chatId) === controller) {
            worktreeRefreshesRef.current.delete(chatId);
            pendingWorktreeUpgradesRef.current.delete(chatId);
          }
        });
    },
    [applyChatReadWorktree, worktreeBranchOfChat],
  );

  const refreshTerminalStatus = useCallback(
    async (chatId: string): Promise<TerminalStatusRefresh> => {
      const chatExternalId = cloudExternalIdOf(chatId);
      terminalStatusRequestsRef.current.get(chatId)?.abort();
      const controller = new AbortController();
      terminalStatusRequestsRef.current.set(chatId, controller);
      const sourceSessionAtStart = agentSessionByChatRef.current.get(chatId);
      try {
        const latest = await fetchJson<
          Pick<CloudChatBootstrap, 'terminalSession' | 'livenessUnknown'> & {
            readonly sourceAgentSessionId?: string;
            readonly messages?: unknown[];
          }
        >(
          `/cloud/chats/${encodeURIComponent(chatExternalId)}/messages?statusOnly=true`,
          { signal: controller.signal },
        );
        const statusSession =
          latest.sourceAgentSessionId ??
          (Array.isArray(latest.messages)
            ? (latest.terminalSession?.sourceAgentSessionId ??
              sourceSessionAtStart)
            : undefined);
        if (
          unmountedRef.current ||
          controller.signal.aborted ||
          terminalStatusRequestsRef.current.get(chatId) !== controller ||
          statusSession === undefined ||
          sourceSessionAtStart !== agentSessionByChatRef.current.get(chatId) ||
          statusSession !== agentSessionByChatRef.current.get(chatId) ||
          clientRef.current?.isTurnActive(chatId) === true
        ) {
          return { kind: 'stale' };
        }
        const previous = terminalSessionsRef.current[chatExternalId];
        const terminalSessions = { ...terminalSessionsRef.current };
        if (latest.terminalSession === undefined) {
          if (latest.livenessUnknown === true) return { kind: 'unknown' };
          if (previous !== undefined) {
            delete terminalSessions[chatExternalId];
            terminalSessionsRef.current = terminalSessions;
            setTerminalSessionsByChat(terminalSessions);
          }
          return { kind: 'live' };
        }
        const workspaceLocalId = shellStateRef.current?.chatSummaries.find(
          (summary) => summary.chatId === chatId,
        )?.workspaceLocalId;
        const terminal: TerminalCloudChat = {
          ...latest.terminalSession,
          workspaceExternalId:
            workspaceLocalId === undefined
              ? ''
              : cloudExternalIdOf(workspaceLocalId),
        };
        terminalSessions[chatExternalId] = terminal;
        if (
          previous?.status !== terminal.status ||
          previous.sourceAgentSessionId !== terminal.sourceAgentSessionId ||
          previous.workspaceExternalId !== terminal.workspaceExternalId
        ) {
          terminalSessionsRef.current = terminalSessions;
          setTerminalSessionsByChat(terminalSessions);
        }
        return { kind: 'terminal', terminal };
      } catch {
        return controller.signal.aborted
          ? { kind: 'stale' }
          : { kind: 'unknown' };
      } finally {
        if (terminalStatusRequestsRef.current.get(chatId) === controller) {
          terminalStatusRequestsRef.current.delete(chatId);
        }
      }
    },
    [],
  );

  const runTurnTerminal = useCallback(
    (chatId: string): void => {
      const forceWaiter = forceTerminalWaitersRef.current.get(chatId);
      if (forceWaiter !== undefined) {
        forceWaiter();
        return;
      }
      stopLeaseRefresh(chatId, true);
      refreshWorktreeChangesAfterTurn(chatId);
      collectTitleUpgrade(chatId, cloudExternalIdOf(chatId));
      collectWorktreeUpgrade(chatId);
      const turnWorktree = shellStateRef.current?.chatSummaries.find(
        (summary) => summary.chatId === chatId,
      )?.worktreeLocalId;
      if (turnWorktree !== undefined) {
        onPullRequestTurnEnded(cloudExternalIdOf(chatId), turnWorktree);
      }
      void refreshTerminalStatus(chatId).then((status) => {
        if (status.kind === 'live' || status.kind === 'terminal') {
          void runQueueDrain(chatId);
        } else if (
          status.kind === 'unknown' &&
          followUpQueue().hasPending(chatId) &&
          !unmountedRef.current
        ) {
          setSendError(CLOUD_CHAT_LIVENESS_UNKNOWN_MESSAGE);
        }
      });
    },
    [
      collectTitleUpgrade,
      collectWorktreeUpgrade,
      onPullRequestTurnEnded,
      followUpQueue,
      refreshTerminalStatus,
      refreshWorktreeChangesAfterTurn,
      runQueueDrain,
      stopLeaseRefresh,
    ],
  );
  const handleTurnAnswered = useCallback((): void => {
    setAnsweredFileSourceRevision((revision) => revision + 1);
  }, []);
  const seedTitleUpgrade = useCallback((chatId: string): void => {
    const title = shellStateRef.current?.chatSummaries.find(
      (candidate) => candidate.chatId === chatId,
    )?.title;
    if (
      title === undefined ||
      !unnamedChatsRef.current.has(chatId) ||
      pendingTitleUpgradesRef.current.has(chatId)
    )
      return;
    unnamedChatsRef.current.delete(chatId);
    pendingTitleUpgradesRef.current.set(chatId, title);
  }, []);
  const turnEnd = useMemo(() => createTurnEnd(), []);
  const turnEndReactions = useMemo(
    (): TurnEndReactions => ({
      seedTitle: seedTitleUpgrade,
      terminal: runTurnTerminal,
      refreshFiles: (chatId) => {
        refreshCloudChatFiles(shellStateRef.current?.chatSummaries, chatId);
        handleTurnAnswered();
      },
    }),
    [handleTurnAnswered, runTurnTerminal, seedTitleUpgrade],
  );
  const handleTurnTerminal = useCallback(
    (
      chatId: string,
      _status?: 'complete' | 'failed',
      turnId?: string,
    ): void => {
      turnEnd.rest(chatId, turnId, turnEndReactions);
    },
    [turnEnd, turnEndReactions],
  );
  const [fileRoots, setFileRoots] = useState<RemoteControlFileRootEntity[]>([]);
  const [fileTree, setFileTree] = useState<
    Record<string, RemoteControlFileTreeNode[]>
  >({});
  const [fileTreeTruncated, setFileTreeTruncated] = useState<
    Record<string, boolean>
  >({});
  const [fileTreeRevisionByRoot, setFileTreeRevisionByRoot] = useState<
    Record<string, number>
  >({});

  const [fileSavedCopies, setFileSavedCopies] = useState<
    Record<string, RemoteControlSavedCopiesStatus>
  >({});
  const fileSourceByRootRef = useRef(
    new Map<
      string,
      {
        source?: 'live' | 'saved';
        decisionSequence: number;
        worktreeLocalId: string;
        tree?: Promise<DeliverableTree>;
      }
    >(),
  );
  const setSavedCopies = useCallback(
    (rootId: string, status: RemoteControlSavedCopiesStatus | null) => {
      setFileSavedCopies((current) => {
        const next = { ...current };
        if (status === null) delete next[rootId];
        else next[rootId] = status;
        return next;
      });
    },
    [],
  );

  const fileLoadGenerationByCacheKeyRef = useRef(new Map<string, number>());
  const fileRequestSequenceRef = useRef(0);

  const beginFileLoadGeneration = useCallback(
    (rootLocalId: string, relativeDir: string): FileLoadGeneration => {
      const cacheKey = fileTreeCacheKey(rootLocalId, relativeDir);
      const generation =
        (fileLoadGenerationByCacheKeyRef.current.get(cacheKey) ?? 0) + 1;
      fileLoadGenerationByCacheKeyRef.current.set(cacheKey, generation);
      return {
        cacheKey,
        isCurrentGeneration: (): boolean =>
          fileLoadGenerationByCacheKeyRef.current.get(cacheKey) === generation,
      };
    },
    [],
  );

  const invalidateFileSystemCache = useCallback(
    (rootLocalId: string, preserveKey?: string): void => {
      fileSourceByRootRef.current.delete(rootLocalId);
      setSavedCopies(rootLocalId, null);
      const cacheKeyPrefix = fileTreeCacheKey(rootLocalId, '');
      for (const [
        cacheKey,
        generation,
      ] of fileLoadGenerationByCacheKeyRef.current) {
        if (cacheKey !== preserveKey && cacheKey.startsWith(cacheKeyPrefix)) {
          fileLoadGenerationByCacheKeyRef.current.set(cacheKey, generation + 1);
        }
      }
      setFileTree((current) =>
        Object.fromEntries(
          Object.entries(current).filter(
            ([cacheKey]) =>
              cacheKey === preserveKey || !cacheKey.startsWith(cacheKeyPrefix),
          ),
        ),
      );
      setFileTreeTruncated((current) =>
        Object.fromEntries(
          Object.entries(current).filter(
            ([cacheKey]) =>
              cacheKey === preserveKey || !cacheKey.startsWith(cacheKeyPrefix),
          ),
        ),
      );
      setFileTreeRevisionByRoot((current) => ({
        ...current,
        [rootLocalId]: (current[rootLocalId] ?? 0) + 1,
      }));
    },
    [setSavedCopies],
  );

  useEffect(() => {
    catalogScopeRef.current = catalogScope;
  }, [catalogScope]);

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    const reloadTaken = reloadRequestsRef.current.take();
    const fanOut = reloadTaken.fanOut;
    let fanOutLanded = false;
    const transcriptController = new AbortController();
    const modelRevisionAtStart = modelMutationRevisionRef.current;
    const bootstrapIdentity = `${accountKey ?? ''}|${authGeneration ?? ''}`;
    let listedRealtimeCursor: number | null = null;
    let listedRealtimeStream = true;
    const settleStreamSource = (): void => {
      setSettledStreamSource((current) =>
        current?.identity === bootstrapIdentity
          ? current
          : {
              identity: bootstrapIdentity,
              cursor: listedRealtimeCursor,
              available: listedRealtimeStream,
            },
      );
    };
    const shellEntityRevisionAtStart = shellEntityMutationRevisionRef.current;
    const usageRevisionAtStart = usageMutationRevisionRef.current;
    const debugActivityRevisionsAtStart = new Map(
      debugActivityRevisionByChatRef.current,
    );
    const settlementRevisionsAtStart = new Map(
      streamSettlementRevisionByChatRef.current,
    );
    const activityRevisionsAtStart = new Map(
      streamActivityRevisionByChatRef.current,
    );
    const rebuildDebugActivity = (data: BootstrapData): void => {
      debugCreatedChatsRef.current.clear();
      const nextDebugActivity = new Map<string, CloudChatDebugActivity>();
      for (const [chatExternalId, messages] of Object.entries(
        data.messagesByChat,
      )) {
        if (accountKey && streamIdentityRef.current === bootstrapIdentity) {
          for (const message of messages) {
            if (message.role === 'USER' && message.clientRequestId) {
              if (
                peekGuestDraft(CHAT_SHELL_SESSION_ID)?.tryItLaunch?.chatId ===
                chatExternalId
              )
                acknowledgeGuestTryItReceipt(
                  CHAT_SHELL_SESSION_ID,
                  message.clientRequestId,
                  accountKey,
                );
              settleTryItContinuationReceipt({
                accountKey,
                chatId: chatExternalId,
                requestId: message.clientRequestId,
              });
            }
          }
        }
        const latestClientRequestId = messages.findLast(
          (message) => message.clientRequestId,
        )?.clientRequestId;
        const lastTurnId = messages.findLast(
          (message) => message.sourceKey,
        )?.sourceKey;
        const chatId = cloudChatLocalId(chatExternalId);
        if (latestClientRequestId || lastTurnId) {
          nextDebugActivity.set(chatId, {
            ...(latestClientRequestId ? { latestClientRequestId } : {}),
            ...(lastTurnId ? { lastTurnId } : {}),
            ...(lastTurnId &&
            lastTurnId !== debugActivityRef.current.get(chatId)?.lastTurnId
              ? { streamSettled: false }
              : {}),
          });
        }
      }
      for (const [chatExternalId, activeTurnId] of Object.entries(
        data.activeTurnIdsByChat ?? {},
      )) {
        const chatId = cloudChatLocalId(chatExternalId);
        nextDebugActivity.set(chatId, {
          ...nextDebugActivity.get(chatId),
          activeTurnId,
          lastTurnId: activeTurnId,
          ...(activeTurnId !== debugActivityRef.current.get(chatId)?.lastTurnId
            ? { streamSettled: false }
            : {}),
        });
      }
      for (const [chatId, activity] of debugActivityRef.current) {
        const observedAfterRequest =
          (debugActivityRevisionByChatRef.current.get(chatId) ?? 0) !==
          (debugActivityRevisionsAtStart.get(chatId) ?? 0);
        if (
          observedAfterRequest ||
          data.degradedBootstrapByChat[cloudExternalIdOf(chatId)]
        ) {
          const hydratedActivity = nextDebugActivity.get(chatId);
          nextDebugActivity.set(
            chatId,
            observedAfterRequest
              ? { ...hydratedActivity, ...activity }
              : { ...activity, ...hydratedActivity },
          );
        }
      }
      debugActivityRef.current = nextDebugActivity;
    };
    const replayConfirmedModelMutations = (
      state: RemoteControlSessionShellState,
      catalog: ModelCatalog,
      prune: boolean,
    ): RemoteControlSessionShellState => {
      let next = state;
      for (const [chatId, mutation] of confirmedModelMutationsRef.current) {
        if (mutation.revision > modelRevisionAtStart) {
          next = patchShellStateWithChatModel(
            next,
            chatId,
            mutation.modelDefinitionId,
            mutation.thinkingLevel,
          );
          if (mutation.answeredModelDefinitionId !== undefined) {
            next = patchShellStateWithAnsweredModel(
              next,
              chatId,
              mutation.answeredModelDefinitionId,
              catalog,
              mutation.answeredModelDefinitionId,
              mutation.answeredHarness,
            );
          }
        } else if (prune) {
          confirmedModelMutationsRef.current.delete(chatId);
        }
      }
      return next;
    };
    const replayConfirmedShellEntityMutations = (
      state: RemoteControlSessionShellState,
      catalog: ModelCatalog,
      prune: boolean,
    ): RemoteControlSessionShellState => {
      let next = state;
      for (const [key, mutation] of confirmedShellEntityMutationsRef.current) {
        if (mutation.kind === 'groups') {
          next = replayConfirmedCloudItemGroups(
            state,
            next,
            mutation,
            prune,
            () => {
              confirmedShellEntityMutationsRef.current.delete(key);
            },
          );
          continue;
        }
        if (mutation.revision > shellEntityRevisionAtStart) {
          next =
            mutation.kind === 'workspace'
              ? patchShellStateWithWorkspace(next, mutation.workspace, catalog)
              : mutation.kind === 'chat'
                ? patchShellStateWithChat(
                    next,
                    mutation.workspaceExternalId,
                    mutation.chat,
                    catalog,
                  )
                : mutation.kind === 'worktree'
                  ? patchShellStateWithWorktree(
                      next,
                      mutation.worktree.workspaceId,
                      mutation.worktree,
                      undefined,
                      catalog,
                    )
                  : applyArchiveTombstone(next, mutation, catalog);
        } else if (prune) {
          confirmedShellEntityMutationsRef.current.delete(key);
        }
      }
      return next;
    };
    const replayConfirmedUsageMutations = (
      state: RemoteControlSessionShellState,
      catalog: ModelCatalog,
      prune: boolean,
      messagesByChat: Readonly<Record<string, readonly CoreMessage[]>>,
      affectedChatId?: string | null,
    ): RemoteControlSessionShellState => {
      const hydratedSourceKeys = new Map<string, Set<string>>();
      const sourceKeysOf = (chatId: string): Set<string> => {
        const cached = hydratedSourceKeys.get(chatId);
        if (cached) return cached;
        const keys = new Set(
          (messagesByChat[cloudExternalIdOf(chatId)] ?? [])
            .filter((message) => message.role === 'ASSISTANT')
            .map((message) => message.sourceKey)
            .filter((key): key is string => key !== undefined),
        );
        hydratedSourceKeys.set(chatId, keys);
        return keys;
      };
      const isHydratedTurn = (mutation: ConfirmedUsageMutation): boolean =>
        mutation.kind === 'turn' &&
        mutation.turn.sourceKey !== undefined &&
        sourceKeysOf(mutation.chatId).has(mutation.turn.sourceKey);
      const isSettledTurn = (mutation: ConfirmedUsageMutation): boolean =>
        mutation.kind === 'turn' &&
        (isHydratedTurn(mutation) ||
          (mutation.turn.sourceKey === undefined &&
            mutation.revision <= usageRevisionAtStart));
      const lastSettledTurnRevision = new Map<string, number>();
      for (const mutation of confirmedUsageMutationsRef.current.values()) {
        if (isSettledTurn(mutation)) {
          lastSettledTurnRevision.set(mutation.chatId, mutation.revision);
        }
      }
      let next = state;
      for (const [key, mutation] of confirmedUsageMutationsRef.current) {
        const superseded =
          mutation.kind === 'compacted' &&
          mutation.revision <
            (lastSettledTurnRevision.get(mutation.chatId) ?? -1);
        const settled =
          mutation.kind === 'turn'
            ? isSettledTurn(mutation)
            : superseded || mutation.revision <= usageRevisionAtStart;
        if (settled) {
          if (prune) confirmedUsageMutationsRef.current.delete(key);
          if (mutation.kind === 'turn' || superseded) continue;
        }
        if (affectedChatId !== undefined && mutation.chatId !== affectedChatId)
          continue;
        next =
          mutation.kind === 'turn'
            ? patchShellStateWithChatUsage(
                next,
                mutation.chatId,
                mutation.turn,
                catalog,
              )
            : patchShellStateWithCompactedContext(
                next,
                mutation.chatId,
                mutation.contextTokens,
              );
      }
      return next;
    };
    const publishTranscriptData = (
      data: BootstrapData,
      options: {
        readonly final: boolean;
        readonly settledChatId?: string;
      },
    ): void => {
      const heldCatalogProjection = heldModelCatalogProjectionOf(
        modelCatalogDataRef.current,
        catalogScopeRef.current,
      );
      const currentModelCatalog = heldCatalogProjection.catalog;
      const confirmedContinuedChatIds = new Set(
        [...continuedReloadRevisionByChatRef.current]
          .filter(
            ([chatId, revision]) =>
              revision <= reloadNonce &&
              Object.hasOwn(data.messagesByChat, cloudExternalIdOf(chatId)) &&
              data.degradedBootstrapByChat[cloudExternalIdOf(chatId)] !==
                true &&
              data.workspaces.some((workspace) =>
                workspace.chats.some(
                  (chat) =>
                    chat.externalId === cloudExternalIdOf(chatId) &&
                    chat.coreAgentSessionId ===
                      continuedChatSummaryByChatRef.current.get(chatId)
                        ?.coreAgentSessionId,
                ),
              ),
          )
          .map(([chatId]) => chatId),
      );
      const projectedWorkspaces = overlayContinuedChatSummaries(
        data.workspaces,
        continuedChatSummaryByChatRef.current,
        confirmedContinuedChatIds,
      );
      const settledExternalId =
        options.settledChatId === undefined
          ? undefined
          : cloudExternalIdOf(options.settledChatId);
      const currentShell = shellStateRef.current;
      const settledWorkspaces =
        settledExternalId === undefined
          ? []
          : projectedWorkspaces.filter((workspace) =>
              workspace.chats.some(
                (chat) => chat.externalId === settledExternalId,
              ),
            );
      const projected = buildCloudShellState(
        settledWorkspaces,
        currentModelCatalog,
        settledExternalId === undefined
          ? {}
          : {
              [settledExternalId]: data.messagesByChat[settledExternalId] ?? [],
            },
        settledExternalId === undefined
          ? {}
          : {
              [settledExternalId]:
                data.toolActivityByChat[settledExternalId] ?? [],
            },
        heldCatalogProjection.modelHarnesses,
        Object.fromEntries(
          Object.entries(data.executionHarnessBindingsByChat).map(
            ([chatId, binding]) => [chatId, binding.harness],
          ),
        ),
        settledExternalId === undefined
          ? {}
          : {
              [settledExternalId]:
                data.harnessWarningsByChat[settledExternalId] ?? [],
            },
        settledExternalId === undefined
          ? {}
          : {
              [settledExternalId]:
                data.compactionsByChat[settledExternalId] ?? [],
            },
        settledExternalId === undefined
          ? {}
          : {
              [settledExternalId]:
                data.taskMessagesByChat[settledExternalId] ?? [],
            },
        settledExternalId === undefined
          ? {}
          : {
              [settledExternalId]:
                data.taskErrorsByChat[settledExternalId] ?? [],
            },
      );
      const projectedWorktrees = new Map(
        projected.worktrees.map((worktree) => [worktree.localId, worktree]),
      );
      let nextShellState =
        currentShell === null
          ? projected
          : settledExternalId === undefined
            ? currentShell
            : {
                ...currentShell,
                worktrees: currentShell.worktrees.map((worktree) => {
                  const refreshed = projectedWorktrees.get(worktree.localId);
                  return refreshed?.lastActivityAt !== undefined &&
                    (worktree.lastActivityAt === undefined ||
                      refreshed.lastActivityAt > worktree.lastActivityAt)
                    ? { ...worktree, lastActivityAt: refreshed.lastActivityAt }
                    : worktree;
                }),
                chatMessages: [
                  ...currentShell.chatMessages.filter(
                    (message) => message.localChatId !== options.settledChatId,
                  ),
                  ...projected.chatMessages.filter(
                    (message) => message.localChatId === options.settledChatId,
                  ),
                ],
                chatSummaries: currentShell.chatSummaries.map((summary) =>
                  summary.chatId === options.settledChatId
                    ? (projected.chatSummaries.find(
                        (next) => next.chatId === summary.chatId,
                      ) ?? summary)
                    : summary,
                ),
              };
      nextShellState = replayConfirmedModelMutations(
        nextShellState,
        currentModelCatalog,
        options.final,
      );
      nextShellState = replayConfirmedShellEntityMutations(
        nextShellState,
        currentModelCatalog,
        options.final,
      );
      nextShellState = replayConfirmedUsageMutations(
        nextShellState,
        currentModelCatalog,
        options.final,
        data.messagesByChat,
        options.settledChatId ?? null,
      );
      nextShellState = reapplyConversationQueueProjection(
        nextShellState,
        boundConversationsRef.current,
        followUpQueue(),
        (clientRequestId) => v2UserMessageIdsRef.current.get(clientRequestId),
      );
      const projectedChatIds = new Set(
        nextShellState.chatSummaries.map((chat) => chat.chatId),
      );
      const onlyProjectedChats = <T>(
        byChat: Readonly<Record<string, T>>,
      ): Readonly<Record<string, T>> =>
        Object.fromEntries(
          Object.entries(byChat).filter(([chatExternalId]) =>
            projectedChatIds.has(cloudChatLocalId(chatExternalId)),
          ),
        );
      const degradedChats = onlyProjectedChats(data.degradedBootstrapByChat);
      const terminalSessionsByChat = {
        ...Object.fromEntries(
          Object.keys(degradedChats).flatMap((chatExternalId) => {
            const previous = terminalSessionsRef.current[chatExternalId];
            return previous === undefined ? [] : [[chatExternalId, previous]];
          }),
        ),
        ...Object.fromEntries(
          Object.entries(data.terminalSessionsByChat).filter(
            ([chatExternalId]) =>
              (continuedReloadRevisionByChatRef.current.get(
                cloudChatLocalId(chatExternalId),
              ) ?? 0) <= reloadNonce,
          ),
        ),
      };
      const resolvedData: BootstrapData = {
        ...data,
        workspaces: projectedWorkspaces,
        terminalSessionsByChat,
      };
      const agentSessionsBeforeBootstrap = agentSessionByChatRef.current;
      agentSessionByChatRef.current = new Map(
        projectedWorkspaces.flatMap((workspace) =>
          workspace.chats.map((chat) => {
            const chatId = cloudChatLocalId(chat.externalId);
            const continuedRevision =
              continuedReloadRevisionByChatRef.current.get(chatId) ?? 0;
            return [
              chatId,
              continuedRevision > reloadNonce
                ? (agentSessionsBeforeBootstrap.get(chatId) ??
                  chat.coreAgentSessionId)
                : chat.coreAgentSessionId,
            ];
          }),
        ),
      );
      unnamedChatsRef.current = new Set(
        projectedWorkspaces.flatMap((workspace) =>
          workspace.chats
            .filter((chat) => chat.title === null)
            .map((chat) => cloudChatLocalId(chat.externalId)),
        ),
      );
      if (options.final) {
        rebuildDebugActivity(data);
      }
      setBootstrap(resolvedData);
      latestBootstrapRef.current = resolvedData;
      terminalSessionsRef.current = terminalSessionsByChat;
      setTerminalSessionsByChat(terminalSessionsByChat);
      policyFallbackModelRef.current =
        heldCatalogProjection.policyFallbackModelId;
      setStreamingActivity((current) => {
        const settledAfterRequest = (chatId: string): boolean =>
          (streamSettlementRevisionByChatRef.current.get(chatId) ?? 0) !==
          (settlementRevisionsAtStart.get(chatId) ?? 0);
        const activityStartedAfterRequest = (chatId: string): boolean =>
          (streamActivityRevisionByChatRef.current.get(chatId) ?? 0) !==
          (activityRevisionsAtStart.get(chatId) ?? 0);
        const unknownChatIds = new Set(
          Object.keys(degradedChats).map(cloudChatLocalId),
        );
        return {
          optimisticPendingChatIds: current.optimisticPendingChatIds,
          liveMessages: new Map(
            [...current.liveMessages].filter(
              ([, event]) =>
                unknownChatIds.has(event.chatId) ||
                settledAfterRequest(event.chatId) ||
                activityStartedAfterRequest(event.chatId),
            ),
          ),
        };
      });
      applyShellState(
        heldCatalogProjection.offered
          ? nextShellState
          : withdrawShellStateModelCatalog(
              nextShellState,
              catalogChatSources(),
            ),
      );
      for (const [chatId, revision] of firstMessageHistoryReloadsRef.current) {
        const externalId = cloudExternalIdOf(chatId);
        if (
          revision > reloadNonce ||
          (options.settledChatId !== chatId && !options.final) ||
          !Object.hasOwn(data.messagesByChat, externalId) ||
          data.degradedBootstrapByChat[externalId] === true
        )
          continue;
        firstMessageHistoryReloadsRef.current.delete(chatId);
        if (data.v2ChatsByExternalId[externalId] !== true)
          replaceConversationTranscript(chatId);
      }
      if (options.settledChatId !== undefined) {
        setTranscriptPendingChatIds((current) =>
          current.filter((chatId) => chatId !== options.settledChatId),
        );
      } else if (options.final) {
        setTranscriptPendingChatIds((current) =>
          current.filter(
            (chatId) =>
              !(cloudExternalIdOf(chatId) in data.messagesByChat) ||
              data.unreadByChat[cloudExternalIdOf(chatId)] === true,
          ),
        );
      }
      if (!options.final) {
        setBootstrapError(null);
        return;
      }
      const continuedChatIds = [...confirmedContinuedChatIds];
      if (continuedChatIds.length > 0) {
        for (const chatId of continuedChatIds) {
          continuedReloadRevisionByChatRef.current.delete(chatId);
          continuedChatSummaryByChatRef.current.delete(chatId);
        }
        setTranscriptEpochByChat((current) => {
          const next = { ...current };
          for (const chatId of continuedChatIds) {
            next[chatId] = (next[chatId] ?? 0) + 1;
          }
          return next;
        });
        for (const chatId of continuedChatIds) {
          queueMicrotask(() => {
            if (!unmountedRef.current) void runQueueDrain(chatId);
          });
        }
      }
      setBootstrapError(null);
      setBootstrapSettlementRevision((revision) => revision + 1);
      settleStreamSource();
    };
    const requestedCatalogScope = catalogScopeRef.current;
    bootstrapCatalogScopeRef.current = requestedCatalogScope;
    const backgroundTranscripts = createBackgroundTranscriptCoalescer();
    const firstScreenShell = firstScreenShellRef.current;
    firstScreenShellRef.current = null;
    const pendingFirstScreen = pendingFirstScreenRef.current;
    pendingFirstScreenRef.current = null;
    const fetchShell = (): Promise<BootstrapShellData> =>
      fetchBootstrapShell(
        trashEnabled,
        organizationIds,
        requestedCatalogScope,
        webCoreEnabledRef.current ? awaitWebCore : null,
      );
    let stageOneLandedLate = false;
    void (
      firstScreenShell !== null &&
      isCatalogForScope(firstScreenShell, requestedCatalogScope)
        ? Promise.resolve(firstScreenShell)
        : pendingFirstScreen !== null
          ? pendingFirstScreen.ready.then(() => {
              const served = bootstrapShellFromFirstScreen(
                (path) => pendingFirstScreen.take(path),
                trashEnabled,
                organizationIds,
                requestedCatalogScope,
              );
              stageOneLandedLate = served !== null;
              return served ?? fetchShell();
            })
          : fetchShell()
    )
      .then((fetchedShell) => {
        if (cancelled) return null;
        bootstrapCatalogScopeRef.current = null;
        const heldCatalog = modelCatalogDataRef.current;
        const catalogData =
          heldCatalog !== null &&
          !isCatalogForScope(fetchedShell, catalogScopeRef.current) &&
          isCatalogForScope(heldCatalog, catalogScopeRef.current)
            ? heldCatalog
            : modelCatalogDataOf(fetchedShell);
        modelCatalogDataRef.current = catalogData;
        setModelCatalogData(catalogData);
        const heldCatalogProjection = heldModelCatalogProjectionOf(
          catalogData,
          catalogScopeRef.current,
        );
        projectedCatalogDataRef.current = heldCatalogProjection.offered
          ? catalogData
          : null;
        const routeShared = routeSharedChatRef.current;
        const listedWorkspaces =
          routeShared === null
            ? fetchedShell.workspaces
            : withRouteSharedChat(fetchedShell.workspaces, routeShared);
        if (listedWorkspaces === fetchedShell.workspaces)
          routeSharedChatRef.current = null;
        const shell =
          listedWorkspaces === fetchedShell.workspaces
            ? fetchedShell
            : { ...fetchedShell, workspaces: listedWorkspaces };
        const projectedShell = {
          ...shell,
          workspaces: overlayContinuedChatSummaries(
            shell.workspaces,
            continuedChatSummaryByChatRef.current,
          ),
        };
        policyFallbackModelRef.current =
          heldCatalogProjection.policyFallbackModelId;
        setTaggedBootstrapShell({ accountKey, shell: projectedShell });
        setClientShellLoaded(true);
        bootstrapWorkspacesRef.current = projectedShell.workspaces;
        listedRealtimeCursor = projectedShell.realtimeCursor;
        listedRealtimeStream = projectedShell.realtimeStream;
        const previous = latestBootstrapRef.current;
        const pendingChatIds = projectedShell.workspaces.flatMap((workspace) =>
          workspace.chats.map((chat) => cloudChatLocalId(chat.externalId)),
        );
        setTranscriptPendingChatIds(pendingChatIds);
        const previewCatalog = heldCatalogProjection.catalog;
        const transcripts = previous ?? EMPTY_BOOTSTRAP_TRANSCRIPTS;
        let previewShellState = buildCloudShellState(
          projectedShell.workspaces,
          previewCatalog,
          transcripts.messagesByChat,
          transcripts.toolActivityByChat,
          heldCatalogProjection.modelHarnesses,
          Object.fromEntries(
            Object.entries(transcripts.executionHarnessBindingsByChat).map(
              ([chatId, binding]) => [chatId, binding.harness],
            ),
          ),
          transcripts.harnessWarningsByChat,
          transcripts.compactionsByChat,
          transcripts.taskMessagesByChat,
          transcripts.taskErrorsByChat,
        );
        previewShellState = replayConfirmedModelMutations(
          previewShellState,
          previewCatalog,
          false,
        );
        previewShellState = replayConfirmedShellEntityMutations(
          previewShellState,
          previewCatalog,
          false,
        );
        previewShellState = replayConfirmedUsageMutations(
          previewShellState,
          previewCatalog,
          false,
          transcripts.messagesByChat,
        );
        previewShellState = reapplyConversationQueueProjection(
          previewShellState,
          boundConversationsRef.current,
          followUpQueue(),
          (clientRequestId) => v2UserMessageIdsRef.current.get(clientRequestId),
        );
        applyShellState(
          heldCatalogProjection.offered
            ? previewShellState
            : withdrawShellStateModelCatalog(
                previewShellState,
                catalogChatSources(),
              ),
        );
        setBootstrapError(null);
        listingWaitersRef.current = settleListingWaiters(
          listingWaitersRef.current,
          reloadNonce,
          true,
        );
        const earlyActivations = earlyActivationsRef.current;
        const rowOwnerChatId = (
          worktreeLocalId: string,
        ): string | undefined => {
          const owner = cloudWorktreeOwnerChatId(
            previewShellState,
            worktreeLocalId,
          );
          return owner === undefined ? undefined : cloudChatLocalId(owner);
        };
        const selectedChatId =
          earlyActivations.at(-1) ??
          routeChatIdRef.current ??
          persistedSelectedChatId(rowOwnerChatId);
        const activatedChatIds = new Set<string>(earlyActivations);
        const bindingsMounted = stageOneLandedLate
          ? new Promise<void>((release) => {
              stageOneCommitWaitersRef.current.push(release);
            })
          : Promise.resolve();
        return bindingsMounted.then(() =>
          cancelled
            ? null
            : fetchBootstrapTranscripts(
                projectedShell,
                previous,
                transcriptController.signal,
                (chatExternalId, progress) => {
                  if (cancelled) return;
                  const chatId = cloudChatLocalId(chatExternalId);
                  if (!pendingChatIds.includes(chatId)) return;
                  backgroundTranscripts.arrive(
                    () =>
                      publishTranscriptData(
                        mergeBootstrapTranscriptProgress(
                          latestBootstrapRef.current ?? previous,
                          progress,
                        ),
                        { final: false, settledChatId: chatId },
                      ),
                    chatId === selectedChatId || activatedChatIds.has(chatId),
                  );
                },
                shell.workspaces,
                {
                  selectedChatId:
                    selectedChatId === undefined
                      ? undefined
                      : cloudExternalIdOf(selectedChatId),
                  lazy: fanOut === 'lazy' && previous !== null,
                  registerActivation: (activate) => {
                    activateTranscriptRef.current = (chatId) => {
                      openedChatIdsRef.current.add(chatId);
                      activatedChatIds.add(chatId);
                      backgroundTranscripts.flush();
                      activate(chatId);
                    };
                    showTranscriptRef.current = (chatId) => {
                      activate(chatId, 'low');
                    };
                    setTranscriptFanOuts((count) => count + 1);
                    const opened =
                      fanOut === 'lazy' ? openedChatIdsRef.current : [];
                    for (const chatId of new Set([
                      ...earlyActivations,
                      ...opened,
                    ])) {
                      if (chatId !== selectedChatId) activate(chatId);
                    }
                    earlyActivationsRef.current = [];
                    setEarlyActivatedChatIds([]);
                  },
                  trustListedProtocol: webCoreEnabledRef.current,
                  ...(accountKey !== undefined && authGeneration !== undefined
                    ? {
                        discoveryScope: conversationDiscoveryScope(
                          accountKey,
                          authGeneration,
                        ),
                      }
                    : {}),
                  onProtocolDiscovered: (
                    chatExternalId,
                    protocolVersion,
                  ): void => {
                    const chatId = cloudChatLocalId(chatExternalId);
                    setProtocolVersionByChat((current) =>
                      current[chatId] === protocolVersion
                        ? current
                        : { ...current, [chatId]: protocolVersion },
                    );
                  },
                },
              ),
        );
      })
      .then((data) => {
        fanOutLanded = true;
        if (!cancelled && data !== null) {
          routeChatIdRef.current = undefined;
          backgroundTranscripts.flush();
          publishTranscriptData(data, { final: true });
        }
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          bootstrapCatalogScopeRef.current = null;
          setBootstrapError(
            error instanceof Error ? error.message : 'bootstrap failed',
          );
          setTranscriptPendingChatIds([]);
          setBootstrapSettlementRevision((revision) => revision + 1);
          settleStreamSource();
          listingWaitersRef.current = settleListingWaiters(
            listingWaitersRef.current,
            reloadNonce,
            false,
          );
        }
      });
    return () => {
      cancelled = true;
      if (!fanOutLanded) reloadTaken.restore();
      backgroundTranscripts.dispose();
      bootstrapCatalogScopeRef.current = null;
      transcriptController.abort();
    };
  }, [
    enabled,
    trashEnabled,
    organizationIds,
    reloadNonce,
    replaceConversationTranscript,
    applyShellState,
    catalogChatSources,
    followUpQueue,
    runQueueDrain,
    accountKey,
    authGeneration,
    awaitWebCore,
  ]);

  const catalogScopeMatches =
    modelCatalogData !== null &&
    isCatalogForScope(modelCatalogData, catalogScope);
  const modelSource = catalogScopeMatches ? modelCatalogData : null;
  const modelCatalog = useMemo(
    () =>
      toModelCatalog(
        modelSource?.models ?? [],
        modelSource?.defaultModelId ?? null,
      ),
    [modelSource],
  );
  const terminalChatsById = useMemo<
    Readonly<Record<string, TerminalCloudChat>>
  >(
    () =>
      Object.fromEntries(
        Object.entries(terminalSessionsByChat).map(([chatId, terminal]) => [
          cloudChatLocalId(chatId),
          terminal,
        ]),
      ),
    [terminalSessionsByChat],
  );
  const modelCatalogRef = useRef(modelCatalog);
  const modelHarnessesRef = useRef<Readonly<Record<string, AiGatewayHarness>>>(
    {},
  );
  const executionHarnessBindingsByChatRef = useRef<
    Readonly<Record<string, AnsweredHarnessBinding>>
  >({});
  useEffect(() => {
    modelCatalogRef.current = modelCatalog;
    modelHarnessesRef.current = modelSource?.modelHarnesses ?? {};
    executionHarnessBindingsByChatRef.current =
      bootstrap?.executionHarnessBindingsByChat ?? {};
  }, [bootstrap, modelSource, modelCatalog]);

  useEffect(() => {
    if (baseShellState === null) return;
    retainWorktreeChanges(baseShellState.worktrees.map((row) => row.localId));
  }, [baseShellState, retainWorktreeChanges]);

  const activeBindingKey = activeBindingChatIds({
    optimisticPendingChatIds: streamingActivity.optimisticPendingChatIds,
    liveMessages: [...streamingActivity.liveMessages.values()],
    deliveringChatIds: new Set([...deliveringChatIds, ...awaitedChatIds]),
  }).join('\n');
  const shownWorktreeIds = useMemo(
    () =>
      new Set([
        ...background.shownWorktreeIds,
        ...collapsedGroupWorktreeIds(baseShellState?.workspaces ?? []),
      ]),
    [background.shownWorktreeIds, baseShellState?.workspaces],
  );
  const listedV2 = useMemo(
    () =>
      webCoreEnabled ? listedV2ChatIds(bootstrapShell?.workspaces ?? []) : [],
    [bootstrapShell?.workspaces, webCoreEnabled],
  );
  const sharedChatScopes = useMemo(
    () =>
      Object.fromEntries(
        (bootstrapShell?.workspaces ?? []).flatMap((workspace) =>
          workspace.chats.flatMap(({ externalId, sharedFrom }) =>
            sharedFrom?.workspace === undefined || sharedFrom.task === undefined
              ? []
              : [
                  [
                    cloudChatLocalId(externalId),
                    {
                      workspaceId: sharedFrom.workspace.id,
                      worktreeId: sharedFrom.task,
                    },
                  ],
                ],
          ),
        ),
      ),
    [bootstrapShell?.workspaces],
  );
  useEffect(() => {
    sharedChatScopesRef.current = sharedChatScopes;
  }, [sharedChatScopes]);
  const boundSets = useMemo(() => {
    if (backgroundChats === null || baseShellState === null) return null;
    const input: Parameters<typeof boundCloudChatIds>[0] = {
      summaries: baseShellState.chatSummaries,
      webCore: true,
      openChatIds: new Set([
        ...background.shownChatIds,
        ...(activeBindingKey === '' ? [] : activeBindingKey.split('\n')),
        ...earlyActivatedChatIds,
        ...(routeChatId === undefined ? [] : [cloudChatLocalId(routeChatId)]),
        ...(bootstrapShell?.workspaces ?? []).flatMap((workspace) =>
          workspace.chats.flatMap((chat) =>
            chat.sharedFrom === undefined
              ? []
              : [cloudChatLocalId(chat.externalId)],
          ),
        ),
      ]),
      v2ChatIds: new Set([
        ...Object.entries(protocolVersionByChat).flatMap(([chatId, version]) =>
          version === 2 ? [chatId] : [],
        ),
        ...Object.keys(bootstrap?.v2ChatsByExternalId ?? {}).map(
          cloudChatLocalId,
        ),
        ...listedV2,
      ]),
    };
    return cloudBindingSets({ ...input, discoveringChatIds });
  }, [
    backgroundChats,
    background.shownChatIds,
    activeBindingKey,
    baseShellState,
    earlyActivatedChatIds,
    routeChatId,
    bootstrapShell?.workspaces,
    protocolVersionByChat,
    bootstrap?.v2ChatsByExternalId,
    listedV2,
    discoveringChatIds,
  ]);
  const boundChatIds = boundSets?.bound ?? null;
  const discoveryOnlyChatIds = boundSets?.discoveryOnly;
  const recheckSharedScopeRef = useRef<
    (chatId: string) => Promise<{
      readonly workspaceId: string;
      readonly worktreeId: string;
    } | null>
  >(async () => null);
  // eslint-disable-next-line react-hooks/preserve-manual-memoization -- it only captures refs
  const webCoreQueue = useMemo(
    () =>
      webCoreQueueRoute(
        // eslint-disable-next-line react-hooks/refs -- the callbacks read it after render
        (externalChatId) => {
          const connection = webCoreRef.current;
          const target = webCoreCommandTarget(
            shellStateRef.current,
            sharedChatScopesRef.current,
            connection,
            cloudChatLocalId(externalChatId),
          );
          return connection === null || target === null
            ? null
            : { ...target, connection };
        },
        // eslint-disable-next-line react-hooks/refs -- the callbacks read it after render
        (externalChatId) =>
          recheckSharedScopeRef.current(cloudChatLocalId(externalChatId)),
        // eslint-disable-next-line react-hooks/refs -- the callbacks read it after render
        () => webCoreRef.current,
      ),
    [],
  );
  const recordDiscoveredV2 = useCallback((chatId: string): void => {
    setProtocolVersionByChat((current) =>
      current[chatId] === 2 ? current : { ...current, [chatId]: 2 },
    );
  }, []);
  useEffect(() => {
    if (backgroundChats === null || boundChatIds === null) return;
    backgroundChats.readParkedWork(
      parkedWorkReads({
        summaries: baseShellState?.chatSummaries ?? [],
        bound: boundChatIds,
        tasksByProject: background.tasksByProject,
        shownWorktreeIds,
        openChatIds: new Set([
          ...background.shownChatIds,
          ...(routeChatId === undefined ? [] : [cloudChatLocalId(routeChatId)]),
        ]),
      }),
    );
  }, [
    backgroundChats,
    boundChatIds,
    baseShellState?.chatSummaries,
    background.tasksByProject,
    background.shownChatIds,
    routeChatId,
    shownWorktreeIds,
  ]);
  const badgeCounts = useMemo(() => {
    if (boundChatIds === null || background.parkedCounts.size === 0)
      return backgroundTaskCounts;
    return new Map([
      ...backgroundTaskCounts,
      ...[...background.parkedCounts].filter(
        ([chatId]) => !boundChatIds.has(chatId),
      ),
    ]);
  }, [backgroundTaskCounts, background.parkedCounts, boundChatIds]);
  const previousBoundChatIdsRef = useRef<ReadonlySet<string> | null>(null);
  useEffect(() => {
    const previous = previousBoundChatIdsRef.current;
    previousBoundChatIdsRef.current = boundChatIds;
    if (previous === null || boundChatIds === null) return;
    for (const chatId of previous)
      if (!boundChatIds.has(chatId)) clearStreamingActivity(chatId);
  }, [boundChatIds, clearStreamingActivity]);

  const shellState = useMemo(() => {
    if (!baseShellState) return null;
    const projected = {
      ...projectCloudWorktreeStreaming(
        baseShellState,
        [
          ...webCoreStreamingChatIds(
            boundChatIds,
            background.activeTaskChatIds,
            threadRunningChatIds,
          ),
          ...streamingActivity.optimisticPendingChatIds,
        ],
        [...streamingActivity.liveMessages.values()],
        continuingChatIds,
        badgeCounts,
      ),
      completedCommandIds,
      failedCommandErrors: {
        ...baseShellState.failedCommandErrors,
        ...failedCommandErrors,
      },
      prStatuses: {
        ...baseShellState.prStatuses,
        ...seedCloudPullRequestStatuses(bootstrap?.workspaces ?? [], {
          prStatuses: pullRequests.prStatuses,
          gitStates: pullRequests.gitStates,
        }),
      },
      prActionRows: pullRequests.actionStates,
      fileRoots,
      fileTree,
      fileTreeTruncated,
      fileTreeRevisionByRoot,
      fileSavedCopies,
      changedFiles: {
        ...baseShellState.changedFiles,
        ...worktreeChanges.changedFiles,
      },
    };
    return overlayQueuedCreditHolds(
      catalogScopeMatches
        ? projected
        : { ...projected, availableModels: [], providerAvailability: {} },
      queuedCreditHolds,
    );
  }, [
    baseShellState,
    badgeCounts,
    background.activeTaskChatIds,
    boundChatIds,
    catalogScopeMatches,
    queuedCreditHolds,
    streamingActivity,
    threadRunningChatIds,
    continuingChatIds,
    completedCommandIds,
    failedCommandErrors,
    fileRoots,
    fileTree,
    fileTreeTruncated,
    fileTreeRevisionByRoot,
    fileSavedCopies,
    worktreeChanges.changedFiles,
    bootstrap,
    pullRequests.prStatuses,
    pullRequests.gitStates,
    pullRequests.actionStates,
  ]);

  const requestReload = useCallback((reconnect?: true): number => {
    reloadRequestsRef.current.request(reconnect ? 'reconnect' : 'full');
    if (!rebuildGateRef.current) {
      let release = (): void => {};
      const promise = new Promise<void>((resolve) => {
        release = resolve;
      });
      rebuildGateRef.current = { promise, release };
    }
    reloadRevisionRef.current += 1;
    setReloadNonce(reloadRevisionRef.current);
    return reloadRevisionRef.current;
  }, []);
  const sharedRechecksRef = useRef(new Map<string, Promise<boolean>>());
  const recheckSharedChat = useCallback(
    (chatId: string): Promise<boolean> => {
      const pending = sharedRechecksRef.current.get(chatId);
      if (pending !== undefined) return pending;
      const recheck = (async () => {
        const listed = await awaitListedRevision(
          (waiter) => listingWaitersRef.current.push(waiter),
          requestReload(),
          REBUILD_GATE_TIMEOUT_MS,
        );
        return (
          listed &&
          bootstrapWorkspacesRef.current.some((workspace) =>
            workspace.chats.some(
              (chat) =>
                chat.sharedFrom !== undefined &&
                cloudChatLocalId(chat.externalId) === chatId,
            ),
          )
        );
      })().finally(() => sharedRechecksRef.current.delete(chatId));
      sharedRechecksRef.current.set(chatId, recheck);
      return recheck;
    },
    [requestReload],
  );
  useEffect(() => {
    recheckSharedScopeRef.current = async (chatId) => {
      if (!(await recheckSharedChat(chatId))) return null;
      const sharedFrom = bootstrapWorkspacesRef.current
        .flatMap((workspace) => workspace.chats)
        .find(
          (chat) => cloudChatLocalId(chat.externalId) === chatId,
        )?.sharedFrom;
      return sharedFrom?.workspace === undefined ||
        sharedFrom.task === undefined
        ? null
        : { workspaceId: sharedFrom.workspace.id, worktreeId: sharedFrom.task };
    };
  }, [recheckSharedChat]);

  const applyCloudGroups = useCallback(
    (workspaceLocalId: string, groups: CloudItemGroupState): void => {
      patchShellState(
        recordConfirmedCloudItemGroups(
          confirmedShellEntityMutationsRef.current,
          ++shellEntityMutationRevisionRef.current,
          workspaceLocalId,
          groups,
        ),
      );
    },
    [patchShellState],
  );
  const refreshCloudGroups = useCallback(
    async (workspaceLocalId: string): Promise<void> => {
      try {
        const groups = cloudItemGroupStateSchema.parse(
          await fetchJson<unknown>(
            `/v1/cloud/workspaces/${encodeURIComponent(
              cloudExternalIdOf(workspaceLocalId),
            )}/item-groups`,
          ),
        );
        if (unmountedRef.current) return;
        applyCloudGroups(workspaceLocalId, groups);
        publishCloudItemGroupChange(workspaceLocalId);
      } catch {}
    },
    [applyCloudGroups],
  );
  useEffect(
    () =>
      enabled
        ? subscribeCloudItemGroupChanges(() => {
            requestReload();
          })
        : undefined,
    [enabled, requestReload],
  );
  const settledStreamIdentity =
    settledStreamSource?.available === true
      ? settledStreamSource.identity
      : null;
  const settledStreamSourceRef = useRef(settledStreamSource);
  useEffect(() => {
    settledStreamSourceRef.current = settledStreamSource;
  }, [settledStreamSource]);
  const openStreamIdentity =
    enabled && settledStreamIdentity === streamIdentity ? streamIdentity : null;
  const [chatAttentionListeners] = useState(
    () => new Set<(signal: CloudAttentionRealtimeSignal) => void>(),
  );
  const streamWebCore = webCoreUnlessRefused(webCore);
  useEffect(() => {
    if (openStreamIdentity === null) return undefined;
    let close: (() => void) | null = null;
    const cancelIdle = whenBrowserIdle(() => {
      const source = settledStreamSourceRef.current;
      const after =
        source?.identity === openStreamIdentity ? source.cursor : null;
      const current = (): boolean =>
        streamIdentityRef.current === openStreamIdentity;
      const gate = createCloudChatAnnouncementGate({
        isKnown: (chatExternalId) => {
          const chatId = cloudChatLocalId(chatExternalId);
          return (
            shellStateRef.current?.chatSummaries.some(
              (summary) => summary.chatId === chatId,
            ) ?? false
          );
        },
        isSettling: () =>
          shellStateRef.current === null ||
          pendingChatCreatesRef.current.size > 0,
        reload: () => {
          if (current()) requestReload();
        },
        delayMs: CLOUD_CHAT_ANNOUNCEMENT_DELAY_MS,
      });
      const handlers = {
        ...(after === null ? {} : { after }),
        onChatCreated: (chatExternalId: string): void => {
          if (current()) gate.announce(chatExternalId);
        },
        onAttention: (signal: CloudAttentionRealtimeSignal): void => {
          if (!current()) return;
          for (const listener of Array.from(chatAttentionListeners))
            listener(signal);
        },
        onResync: (): void => {
          if (current()) requestReload();
        },
      };
      const unsubscribe = streamWebCore
        ? subscribeCloudWorkspaceChangesOverWebCore({
            connection: streamWebCore,
            ...handlers,
          })
        : subscribeCloudWorkspaceChanges(handlers);
      close = (): void => {
        unsubscribe();
        gate.dispose();
      };
    });
    return (): void => {
      cancelIdle();
      close?.();
    };
  }, [
    openStreamIdentity,
    requestReload,
    chatAttentionListeners,
    streamWebCore,
  ]);
  const subscribeChatAttention = useCallback(
    (
      listener: (signal: CloudAttentionRealtimeSignal) => void,
    ): (() => void) => {
      if (openStreamIdentity === null) return (): void => undefined;
      chatAttentionListeners.add(listener);
      return (): void => {
        chatAttentionListeners.delete(listener);
      };
    },
    [chatAttentionListeners, openStreamIdentity],
  );

  const projectModelCatalog = useCallback(
    (catalogData: CloudModelCatalogData | null): void => {
      if (projectedCatalogDataRef.current === catalogData) return;
      const sources = catalogChatSources();
      const patched = patchShellState((state) =>
        catalogData === null
          ? withdrawShellStateModelCatalog(state, sources)
          : patchShellStateWithModelCatalog(
              state,
              toModelCatalog(catalogData.models, catalogData.defaultModelId),
              catalogData.modelHarnesses,
              sources,
            ),
      );
      if (!patched) return;
      projectedCatalogDataRef.current = catalogData;
      policyFallbackModelRef.current =
        catalogData === null ? undefined : policyFallbackModelIdOf(catalogData);
    },
    [catalogChatSources, patchShellState],
  );

  useEffect(() => {
    if (!enabled) return;
    if (catalogScopeMatches) {
      projectModelCatalog(modelCatalogDataRef.current);
      return;
    }
    projectModelCatalog(null);
    const bootstrapScope = bootstrapCatalogScopeRef.current;
    if (
      bootstrapScope !== null &&
      bootstrapScope.workspaceId === catalogScope.workspaceId &&
      bootstrapScope.organizationId === catalogScope.organizationId
    ) {
      return;
    }
    let cancelled = false;
    void fetchModelCatalog(
      catalogScope,
      webCoreEnabledRef.current ? awaitWebCore : null,
    ).then(
      (catalogData) => {
        if (cancelled) return;
        modelCatalogDataRef.current = catalogData;
        setModelCatalogData(catalogData);
        projectModelCatalog(catalogData);
      },
      () => {
        if (!cancelled) requestReload();
      },
    );
    return (): void => {
      cancelled = true;
    };
  }, [
    enabled,
    catalogScope,
    catalogScopeMatches,
    projectModelCatalog,
    requestReload,
    awaitWebCore,
  ]);

  const retireChats = useCallback(
    (chatIds: readonly string[]): RetiredChat[] => {
      return chatIds.map((chatId) => {
        const drainParked = pendingQueueDrainsRef.current.delete(chatId);
        const statusRequest = terminalStatusRequestsRef.current.get(chatId);
        const expectedTitle = pendingTitleUpgradesRef.current.get(chatId);
        const retired: RetiredChat = {
          chatId,
          drainArmed: drainParked || statusRequest !== undefined,
          ...(expectedTitle === undefined
            ? {}
            : {
                titleUpgrade: {
                  expectedTitle,
                  collecting: titleRefreshesRef.current.has(chatId),
                },
              }),
        };
        statusRequest?.abort();
        terminalStatusRequestsRef.current.delete(chatId);
        cancelTitleRefresh(chatId);
        cancelWorktreeRefresh(chatId);
        unnamedChatsRef.current.delete(chatId);
        clearStreamingActivity(chatId);
        stopLeaseRefresh(chatId, true);
        markRetirement(chatId, true);
        return retired;
      });
    },
    [
      cancelTitleRefresh,
      cancelWorktreeRefresh,
      clearStreamingActivity,
      markRetirement,
      stopLeaseRefresh,
    ],
  );

  const restoreRetiredChats = useCallback(
    (retired: readonly RetiredChat[]): void => {
      const collecting: string[] = [];
      for (const chat of retired) {
        markRetirement(chat.chatId, false);
        if (chat.drainArmed && followUpQueue().hasPending(chat.chatId)) {
          pendingQueueDrainsRef.current.add(chat.chatId);
        }
        if (chat.titleUpgrade !== undefined) {
          pendingTitleUpgradesRef.current.set(
            chat.chatId,
            chat.titleUpgrade.expectedTitle,
          );
          if (chat.titleUpgrade.collecting) collecting.push(chat.chatId);
        }
      }
      requestReload();
      if (collecting.length === 0) return;
      void awaitRebuild().then(() => {
        if (unmountedRef.current) return;
        for (const chatId of collecting) {
          collectTitleUpgrade(chatId, cloudExternalIdOf(chatId));
        }
      });
    },
    [
      awaitRebuild,
      collectTitleUpgrade,
      followUpQueue,
      markRetirement,
      requestReload,
    ],
  );

  const settleRetiredChats = useCallback(
    (retired: readonly RetiredChat[]): void => {
      for (const chat of retired) {
        clientRef.current?.resetStream(chat.chatId);
        markRetirement(chat.chatId, false);
        releaseQueuedCreditHold(chat.chatId);
        if (
          creditRecoveryChatIdRef.current === chat.chatId &&
          creditRecoveryOriginRef.current === 'queue'
        )
          dismissCreditRecovery();
      }
    },
    [dismissCreditRecovery, markRetirement, releaseQueuedCreditHold],
  );

  const releaseSettledArchive = useCallback(
    (key: string, archive: ActiveArchive): void => {
      if (
        archive.confirmed &&
        archive.overlappingCreates.size === 0 &&
        activeArchivesRef.current.get(key) === archive
      ) {
        activeArchivesRef.current.delete(key);
      }
    },
    [],
  );

  const trackChatCreate = useCallback(
    (placement: ChatPlacement): ChatCreate => {
      const create: ChatCreate = {
        placement,
        release: (): void => {
          pendingChatCreatesRef.current.delete(create);
          for (const [key, archive] of activeArchivesRef.current) {
            if (archive.overlappingCreates.delete(create))
              releaseSettledArchive(key, archive);
          }
        },
      };
      pendingChatCreatesRef.current.add(create);
      for (const archive of activeArchivesRef.current.values()) {
        if (!archive.confirmed && archiveCovers(archive.target, placement))
          archive.overlappingCreates.add(create);
      }
      return create;
    },
    [releaseSettledArchive],
  );

  const retireIntoArchive = useCallback(
    (chat: CloudChatSummary, create: ChatCreate): ActiveArchive | undefined => {
      const archive = [...activeArchivesRef.current.values()].find(
        (candidate) => candidate.overlappingCreates.has(create),
      );
      if (archive === undefined) return undefined;
      const chatId = cloudChatLocalId(chat.externalId);
      const retired = retireChats([chatId]);
      createdCapabilitySelectionsRef.current.delete(chatId);
      if (archive.confirmed) {
        settleRetiredChats(retired);
        return archive;
      }
      archive.retired.push(...retired);
      const catalog = modelCatalogRef.current;
      patchShellState((state) =>
        applyArchiveTombstone(state, archive.target, catalog),
      );
      return archive;
    },
    [patchShellState, retireChats, settleRetiredChats],
  );

  const archiveOptimistically = useCallback(
    async (
      request: CloudWorktreeArchiveRequest,
      chatIds: readonly string[],
      target: ArchiveTarget,
      settle?: (
        answer: unknown,
        retryAfterSeconds: number | null,
      ) => Promise<void>,
    ): Promise<void> => {
      const key = archiveTombstoneKey(target);
      const catalog = modelCatalogRef.current;
      let answer: (outcome: 'confirmed' | 'refused') => void = () => {};
      const archive: ActiveArchive = {
        target,
        retired: retireChats(chatIds),
        confirmed: false,
        overlappingCreates: new Set(
          [...pendingChatCreatesRef.current].filter((create) =>
            archiveCovers(target, create.placement),
          ),
        ),
        outcome: new Promise((resolve) => {
          answer = resolve;
        }),
      };
      activeArchivesRef.current.set(key, archive);
      confirmedShellEntityMutationsRef.current.set(key, {
        ...target,
        revision: Number.POSITIVE_INFINITY,
      });
      const patched = patchShellState((state) =>
        applyArchiveTombstone(state, target, catalog),
      );
      try {
        const answer =
          request.answered ??
          (await request.send?.()) ??
          (await fetchJsonAnswer<unknown>(request.url, {
            method: request.method,
            ...(request.headers === undefined
              ? {}
              : { headers: request.headers }),
            ...(request.body === undefined ? {} : { body: request.body }),
          }));
        await settle?.(answer.body, answer.retryAfterSeconds);
      } catch (error) {
        if (activeArchivesRef.current.get(key) === archive)
          activeArchivesRef.current.delete(key);
        confirmedShellEntityMutationsRef.current.delete(key);
        restoreRetiredChats(archive.retired);
        answer('refused');
        throw error;
      }
      settleRetiredChats(archive.retired);
      archive.confirmed = true;
      answer('confirmed');
      const revision = shellEntityMutationRevisionRef.current + 1;
      shellEntityMutationRevisionRef.current = revision;
      confirmedShellEntityMutationsRef.current.set(key, {
        ...target,
        revision,
      });
      releaseSettledArchive(key, archive);
      if (!patched || trashEnabled) requestReload();
    },
    [
      patchShellState,
      releaseSettledArchive,
      requestReload,
      restoreRetiredChats,
      retireChats,
      settleRetiredChats,
      trashEnabled,
    ],
  );

  const archiveCloudWorkspace = useCallback(
    async (
      workspaceLocalId: string,
      mode: 'archive' | 'delete' = 'archive',
    ): Promise<void> => {
      if (mode === 'delete' && !trashEnabled)
        throw new Error('Delete is not available.');
      const workspaceExternalId = cloudExternalIdOf(workspaceLocalId);
      const workspaceChatIds = (shellStateRef.current?.chatSummaries ?? [])
        .filter((chat) => chat.workspaceLocalId === workspaceLocalId)
        .map((chat) => chat.chatId);
      await awaitChatForks(workspaceChatIds);
      const shownRows = shellStateRef.current?.worktrees ?? [];
      try {
        await archiveOptimistically(
          {
            url: `/cloud/workspaces/${encodeURIComponent(workspaceExternalId)}?mode=${mode}`,
            method: 'DELETE',
          },
          workspaceChatIds,
          { kind: 'archived-workspace', workspaceLocalId, mode },
        );
      } catch (error) {
        throw (
          worktreeLifecycleRef.current?.noteProjectArchiveRefusal(
            workspaceLocalId,
            mode,
            error,
            shownRows,
          ) ?? error
        );
      }
      if (mode === 'delete') {
        try {
          await terminalRuntime?.purgeProject(workspaceLocalId);
        } catch {}
      }
      confirmedShellEntityMutationsRef.current.delete(
        `workspace:${workspaceExternalId}`,
      );
      for (const [key, mutation] of confirmedShellEntityMutationsRef.current) {
        if (
          (mutation.kind === 'chat' &&
            mutation.workspaceExternalId === workspaceExternalId) ||
          (mutation.kind === 'worktree' &&
            mutation.worktree.workspaceId === workspaceExternalId)
        ) {
          confirmedShellEntityMutationsRef.current.delete(key);
        }
      }
    },
    [archiveOptimistically, awaitChatForks, trashEnabled, terminalRuntime],
  );

  const archiveCloudWorktree = useCallback(
    async (
      worktreeLocalId: string,
      mode: 'archive' | 'delete' = 'archive',
    ): Promise<void> => {
      if (mode === 'delete' && !trashEnabled)
        throw new Error('Delete is not available.');
      if (
        shellStateRef.current !== null &&
        isCloudRepositoryWorktree(shellStateRef.current, worktreeLocalId)
      ) {
        const lifecycle = worktreeLifecycleRef.current;
        if (lifecycle === null)
          throw new Error(CLOUD_WORKTREE_ACTION_FAILED_MESSAGE);
        await lifecycle.archiveRepositoryWorktree(worktreeLocalId, mode);
        return;
      }
      const chatExternalId = cloudExternalIdOf(worktreeLocalId);
      const worktreeChatIds = (shellStateRef.current?.chatSummaries ?? [])
        .filter((chat) => chat.worktreeLocalId === worktreeLocalId)
        .map((chat) => chat.chatId);
      await awaitChatForks(worktreeChatIds);
      const connection = webCoreUnlessRefused(webCoreRef.current);
      const target = webCoreChatTarget(
        shellStateRef.current,
        cloudChatLocalId(chatExternalId),
      );
      await archiveOptimistically(
        {
          url: `/cloud/chats/${encodeURIComponent(chatExternalId)}?mode=${mode}`,
          method: 'DELETE',
          ...(connection === null || target === null
            ? {}
            : { send: () => closeChatOverWebCore(connection, target, mode) }),
        },
        worktreeChatIds,
        { kind: 'archived-worktree', worktreeLocalId, mode },
      );
      if (mode === 'delete') {
        try {
          await terminalRuntime?.purgeWorktrees([worktreeLocalId]);
        } catch {}
      }
      confirmedShellEntityMutationsRef.current.delete(`chat:${chatExternalId}`);
    },
    [archiveOptimistically, awaitChatForks, trashEnabled, terminalRuntime],
  );

  const reorderCloudWorkspace = useCallback(
    async (activeLocalId: string, overLocalId: string): Promise<void> => {
      const move = {
        activeWorkspaceId: cloudExternalIdOf(activeLocalId),
        overWorkspaceId: cloudExternalIdOf(overLocalId),
      };
      const connection = webCoreUnlessRefused(webCoreRef.current);
      if (connection === null) {
        await fetchJson<{ reordered: boolean }>('/cloud/workspaces/reorder', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(move),
        });
      } else {
        const visibleWorkspaceIds = (shellStateRef.current?.workspaces ?? [])
          .filter((workspace) => workspace.sharedFrom === undefined)
          .map((workspace) => cloudExternalIdOf(workspace.localId));
        await webCoreRequest(
          connection,
          'core.workspace.reorder',
          keyedParams({ ...move, visibleWorkspaceIds }),
        );
      }
      requestReload();
    },
    [requestReload],
  );

  const bootstrapReady = bootstrapShell !== null;
  const chainChatOperation = useCallback(
    <T>(chatId: string, run: () => Promise<T>): Promise<T> => {
      const release = holdBinding(chatId);
      return chainPerChat(chatOperationsRef.current, chatId, run).finally(
        release,
      );
    },
    [holdBinding],
  );

  const recordAnsweredModel = useCallback(
    (chatId: string, modelDefinitionId: string): void => {
      void chainChatOperation(chatId, async () => {
        await awaitRebuild();
        const catalog = modelCatalogRef.current;
        const harnessOf = (
          modelId: string | undefined,
        ): AiGatewayHarness | undefined =>
          modelId === undefined
            ? undefined
            : modelHarnessesRef.current[modelId];
        const chatExternalId = cloudExternalIdOf(chatId);
        const serverBinding =
          executionHarnessBindingsByChatRef.current[chatExternalId];
        let answeredHarness: AiGatewayHarness | undefined =
          harnessOf(modelDefinitionId) ??
          (serverBinding?.modelDefinitionId === modelDefinitionId
            ? serverBinding.harness
            : undefined);
        if (answeredHarness === undefined) {
          try {
            const latest = await fetchJson<CloudChatBootstrap>(
              `/cloud/chats/${encodeURIComponent(chatExternalId)}/messages`,
            );
            answeredHarness =
              latestAnsweredModelDefinitionId(latest.messages) ===
              modelDefinitionId
                ? latest.executionHarness
                : undefined;
            if (answeredHarness !== undefined) {
              executionHarnessBindingsByChatRef.current = {
                ...executionHarnessBindingsByChatRef.current,
                [chatExternalId]: {
                  modelDefinitionId,
                  harness: answeredHarness,
                },
              };
            }
          } catch {}
        }
        const rememberedModelDefinitionId = modelByChatRef.current.get(chatId);
        const projectedModelDefinitionId =
          shellStateRef.current?.chatSummaries.find(
            (summary) => summary.chatId === chatId,
          )?.model;
        const pendingModelDefinitionId =
          rememberedModelDefinitionId ?? projectedModelDefinitionId;
        const pendingHarness = harnessOf(pendingModelDefinitionId);
        const pendingIsSelectable =
          pendingModelDefinitionId === undefined ||
          catalog.some((option) => option.id === pendingModelDefinitionId);
        if (
          rememberedModelDefinitionId === undefined &&
          pendingModelDefinitionId !== undefined &&
          pendingIsSelectable
        ) {
          modelByChatRef.current.set(chatId, pendingModelDefinitionId);
        }
        if (
          pendingModelDefinitionId !== undefined &&
          (!pendingIsSelectable ||
            (answeredHarness !== undefined &&
              pendingHarness !== undefined &&
              pendingHarness !== answeredHarness))
        ) {
          const answeredIsSelectable = catalog.some(
            (option) => option.id === modelDefinitionId,
          );
          if (answeredIsSelectable) {
            modelByChatRef.current.set(chatId, modelDefinitionId);
          } else {
            modelByChatRef.current.delete(chatId);
          }
          patchShellState((state) =>
            patchShellStateWithAnsweredModel(
              state,
              chatId,
              modelDefinitionId,
              catalog,
              modelDefinitionId,
              answeredHarness,
            ),
          );
          const connection = webCoreUnlessRefused(webCoreRef.current);
          const target = webCoreChatTarget(shellStateRef.current, chatId);
          const updated: CloudChatModelAnswer | null =
            connection !== null &&
            target !== null &&
            (answeredIsSelectable || servesChatModelClear(connection))
              ? await setChatModelOverWebCore(
                  connection,
                  target,
                  answeredIsSelectable ? modelDefinitionId : null,
                  answeredHarness,
                )
              : readChatSummary(
                  (
                    await fetchJson<{ chat: unknown }>(
                      `/cloud/chats/${encodeURIComponent(cloudExternalIdOf(chatId))}`,
                      {
                        method: 'PATCH',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                          modelDefinitionId: answeredIsSelectable
                            ? modelDefinitionId
                            : null,
                        }),
                      },
                    )
                  ).chat,
                );
          if (updated === null) {
            throw new Error('cloud chat model response is invalid');
          }
          const revision = modelMutationRevisionRef.current + 1;
          modelMutationRevisionRef.current = revision;
          confirmedModelMutationsRef.current.set(chatId, {
            revision,
            modelDefinitionId: updated.modelDefinitionId,
            thinkingLevel: updated.thinkingLevel,
            answeredModelDefinitionId: modelDefinitionId,
            answeredHarness,
          });
          if (updated.modelDefinitionId === null) {
            modelByChatRef.current.delete(chatId);
          } else {
            modelByChatRef.current.set(chatId, updated.modelDefinitionId);
          }
          patchShellState((state) => {
            const withPersistedModel =
              updated.modelDefinitionId === null
                ? state
                : patchShellStateWithChatModel(
                    state,
                    chatId,
                    updated.modelDefinitionId,
                    updated.thinkingLevel,
                  );
            return patchShellStateWithAnsweredModel(
              withPersistedModel,
              chatId,
              modelDefinitionId,
              catalog,
              modelDefinitionId,
              answeredHarness,
            );
          });
          const selected = catalog.find(
            (option) => option.id === updated.modelDefinitionId,
          );
          if (selected?.supportedThinkingLevels?.length === 0) {
            thinkingByChatRef.current.set(chatId, null);
          }
          return;
        }
        patchShellState((state) =>
          patchShellStateWithAnsweredModel(
            state,
            chatId,
            modelDefinitionId,
            catalog,
            pendingModelDefinitionId,
            answeredHarness,
          ),
        );
      }).catch(() => {
        setSendError(CLOUD_MODEL_RECONCILE_FAILED);
      });
    },
    [awaitRebuild, chainChatOperation, patchShellState],
  );

  const recordTurnUsage = useCallback(
    (chatId: string, turn: CloudTurnUsage): void => {
      const catalog = modelCatalogRef.current;
      const revision = usageMutationRevisionRef.current + 1;
      usageMutationRevisionRef.current = revision;
      confirmedUsageMutationsRef.current.set(revision, {
        revision,
        chatId,
        kind: 'turn',
        turn,
      });
      patchShellState((state) =>
        patchShellStateWithChatUsage(state, chatId, turn, catalog),
      );
    },
    [patchShellState],
  );
  const recordCompactedContext = useCallback(
    (chatId: string, contextTokens: number): void => {
      const revision = usageMutationRevisionRef.current + 1;
      usageMutationRevisionRef.current = revision;
      confirmedUsageMutationsRef.current.set(revision, {
        revision,
        chatId,
        kind: 'compacted',
        contextTokens,
      });
      patchShellState((state) =>
        patchShellStateWithCompactedContext(state, chatId, contextTokens),
      );
    },
    [patchShellState],
  );
  const answerSinksRef = useRef({
    recordAnsweredModel,
    recordTurnUsage,
    recordCompactedContext,
  });
  useEffect(() => {
    answerSinksRef.current = {
      recordAnsweredModel,
      recordTurnUsage,
      recordCompactedContext,
    };
  }, [recordAnsweredModel, recordTurnUsage, recordCompactedContext]);
  const answerRecorder = useMemo(
    () =>
      // eslint-disable-next-line react-hooks/refs -- the callbacks read it after render
      createAnswerRecorder({
        model: (chatId, modelId) => {
          void answerSinksRef.current.recordAnsweredModel(chatId, modelId);
        },
        usage: (chatId, turn) =>
          answerSinksRef.current.recordTurnUsage(chatId, turn),
        compacted: (chatId, tokens) =>
          answerSinksRef.current.recordCompactedContext(chatId, tokens),
        answered: handleTurnAnswered,
      }),
    [handleTurnAnswered],
  );
  const handleWebCoreRunning = useCallback(
    (chatId: string, running: boolean): void => {
      if (running) threadRunningRef.current.add(chatId);
      else threadRunningRef.current.delete(chatId);
      const activity = viewActivityRef.current.get(chatId);
      if (activity !== undefined)
        cloudInteractionStore.observe(chatId, {
          ...activity,
          running: activity.running || running,
        });
      setThreadRunningChatIds((current) => {
        if (current.has(chatId) === running) return current;
        const next = new Set(current);
        if (running) next.add(chatId);
        else next.delete(chatId);
        return next;
      });
    },
    [],
  );
  const handleWebCoreMeter = useCallback(
    (chatId: string, meter: CloudChatMeter): void => {
      answerRecorder.answer(chatId, answerOfMeter(meter));
    },
    [answerRecorder],
  );
  const handleWebCoreCompactionRead = useCallback(
    (chatId: string, read: CloudChatCompactionRead): void => {
      answerRecorder.compactionRead(chatId, read);
    },
    [answerRecorder],
  );

  const loadConversationHistory = useCallback(
    async (chatId: string, before: string | null) => {
      const bound = boundConversationsRef.current.get(chatId);
      if (
        bound?.view.binding?.protocolVersion === 1 ||
        protocolVersionByChatRef.current[chatId] === 1
      )
        return 'v1' as const;
      if (bound === undefined) {
        const summary = shellStateRef.current?.chatSummaries.find(
          (each) => each.chatId === chatId,
        );
        const ids =
          summary?.workspaceLocalId === undefined ||
          summary.worktreeLocalId === undefined
            ? null
            : {
                workspaceLocalId: summary.workspaceLocalId,
                worktreeLocalId: summary.worktreeLocalId,
              };
        const target =
          ids === null
            ? null
            : webCoreChatTarget(shellStateRef.current, chatId);
        const page = await readUnboundCloudChatHistory(
          webCoreRef.current,
          target === null ? null : { key: chatId, ...target },
          before,
        );
        if (page === undefined || page === 'v1') return page;
        if (ids === null) throw new Error('Could not load older messages');
        return {
          chatId,
          scope: 'worktree' as const,
          ...ids,
          segment: 'historical' as const,
          messages: page.messages,
          nextCursor: page.nextCursor,
        };
      }
      if (bound.view.binding == null) return null;
      await bound.resource.loadOlder();
      const current = boundConversationsRef.current.get(chatId);
      if (current?.resource !== bound.resource) {
        return null;
      }
      const view = current.resource.getSnapshot();
      const binding = view.binding;
      if (binding == null) return null;
      if (binding.protocolVersion !== 2) return 'v1' as const;
      return {
        chatId,
        scope: 'worktree' as const,
        workspaceLocalId: binding.workspaceLocalId,
        worktreeLocalId: binding.worktreeLocalId,
        segment: 'historical' as const,
        messages: view.transcript
          .flatMap((row) => row.projected)
          .map(viewToRemoteControlChatMessage),
        nextCursor: view.hasMoreHistory ? view.historyCursor : null,
      };
    },
    [],
  );

  const createWorktreeFromClient = useCallback(
    async (
      args: RemoteControlWorktreeCreatePayload,
    ): Promise<WorktreeCreateResult> => {
      const send = sendCommandRef.current;
      if (send === null) {
        throw new Error('cloud: worktree.create is not supported');
      }
      const response = await send({
        type: 'portal.worktree.create',
        target: { workspaceLocalId: args.workspaceId },
        payload: { ...args },
      });
      if (response.error !== undefined) throw new Error(response.error);
      const worktreeId = response.result?.id;
      return typeof worktreeId !== 'string' || response.result?.pending === true
        ? { status: 'pending' }
        : { status: 'completed', worktreeId };
    },
    [],
  );
  const updateWorktreeFromClient = useCallback(
    async (args: RemoteControlWorktreeUpdatePayload): Promise<void> => {
      const send = sendCommandRef.current;
      if (send === null) {
        throw new Error('cloud: worktree.update is not supported');
      }
      const response = await send({
        type: 'portal.worktree.update',
        target: {
          workspaceLocalId: args.workspaceId,
          worktreeLocalId: args.worktreeId,
        },
        payload: { ...args },
      });
      if (response.error !== undefined) throw new Error(response.error);
    },
    [],
  );

  const client = useMemo(
    () =>
      bootstrapReady
        ? // eslint-disable-next-line react-hooks/refs -- the callbacks read it after render
          createCloudCanopyClient({
            feedbackReportsSupported: accountKey !== undefined,
            marketplaceSourcesSupported: accountKey !== undefined,
            marketplaceSourceAddContext: {
              isCurrent: () =>
                sourceAddIdentityRef.current === modelLibraryIdentity,
              canCleanup: () =>
                accountKey !== undefined &&
                sourceAddIdentityRef.current === modelLibraryIdentity,
            },
            billingFeePercent,
            ...(accountKey === undefined
              ? {}
              : { reviewApprovalsUserId: accountKey }),
            providerApiKeysSupported: providerApiKeys,
            personalOrganizationUpgradeSupported:
              organizationOperationsEligible,
            organizationInvitesSupported: organizationOperationsEligible,
            terminal: terminalRuntime,
            trashEnabled,
            get shellState(): RemoteControlSessionShellState {
              return shellStateRef.current ?? EMPTY_CLOUD_SHELL_STATE;
            },
            onChatActivated: (chatId) => activateTranscriptRef.current(chatId),
            loadConversationHistory,
            onItemGroupsChanged: applyCloudGroups,
            onStreamSettled: clearStreamingActivity,
            onTurnTerminal: handleTurnTerminal,
            queueCancel: cancelQueuedMessage,
            queueEdit: editQueuedMessage,
            queueForce: forceQueuedMessage,
            queueSetEditLock: setQueuedMessageEditLock,
            archiveWorkspace: archiveCloudWorkspace,
            archiveWorktree: archiveCloudWorktree,
            reorderWorkspaces: reorderCloudWorkspace,
            onFileSystemChange: invalidateFileSystemCache,
            createWorktree: createWorktreeFromClient,
            updateWorktree: updateWorktreeFromClient,
            retryWorktreeSetup: async (
              worktreeLocalId,
              repositoryId,
            ): Promise<void> => {
              const lifecycle = worktreeLifecycleRef.current?.lifecycle;
              if (lifecycle === undefined)
                throw new Error('cloud: setup is not available');
              await lifecycle.retryWorktreeSetup(worktreeLocalId, repositoryId);
            },
            cancelWorktreeSetup: async (
              worktreeLocalId,
              repositoryId,
            ): Promise<void> => {
              const lifecycle = worktreeLifecycleRef.current?.lifecycle;
              if (lifecycle === undefined)
                throw new Error('cloud: setup is not available');
              await lifecycle.cancelWorktreeSetup(
                worktreeLocalId,
                repositoryId,
              );
            },
            cloudGitEnabled,
            cloudChangedFilesEnabled: cloudGitEnabled,
            refreshWorktreeChanges,
            worktreeCreationAvailable,
            webCore: () => webCoreRef.current,
            awaitWebCore: async () => {
              if (!webCoreEnabledRef.current) return null;
              const owner = await awaitWebCore();
              await webCoreOnlineOrEnded(owner);
              return owner;
            },
            webCoreGit: pullRequests.webCoreGit,
            webCoreEnabled,
            ...(pullRequests.port === undefined
              ? {}
              : { pullRequests: pullRequests.port }),
          })
        : null,
    [
      bootstrapReady,
      accountKey,
      modelLibraryIdentity,
      billingFeePercent,
      organizationOperationsEligible,
      terminalRuntime,
      awaitWebCore,
      trashEnabled,
      loadConversationHistory,
      clearStreamingActivity,
      handleTurnTerminal,
      cancelQueuedMessage,
      editQueuedMessage,
      forceQueuedMessage,
      setQueuedMessageEditLock,
      archiveCloudWorkspace,
      archiveCloudWorktree,
      reorderCloudWorkspace,
      invalidateFileSystemCache,
      applyCloudGroups,
      createWorktreeFromClient,
      updateWorktreeFromClient,
      cloudGitEnabled,
      worktreeCreationAvailable,
      webCoreEnabled,
      providerApiKeys,
      pullRequests.port,
      pullRequests.webCoreGit,
      refreshWorktreeChanges,
    ],
  );

  const onConversationSnapshot = useCallback(
    (
      chatId: string,
      resource: ConversationHostBindingResource,
      view: ConversationPresentationView,
      identity: CloudConversationBindingDescriptor,
    ): void => {
      const delivering = view.localDeliveries.some(holdsConversationBinding);
      const discovering =
        view.hostStatus === 'discovering' || view.hostStatus === 'opening';
      const mark =
        (on: boolean) =>
        (current: ReadonlySet<string>): ReadonlySet<string> => {
          if (current.has(chatId) === on) return current;
          const next = new Set(current);
          if (on) next.add(chatId);
          else next.delete(chatId);
          return next;
        };
      setDeliveringChatIds(mark(delivering));
      setDiscoveringChatIds(mark(discovering));
      noteConversationLoadError(chatId, view.snapshotError?.message);
      noteOlderPageError(chatId, view.olderPageError ?? null);
      if (view.binding?.protocolVersion === 2) {
        const activity = {
          running: view.running,
          attached: view.attachment === 'attached',
        };
        viewActivityRef.current.set(chatId, activity);
        cloudInteractionStore.observe(chatId, {
          ...activity,
          running: activity.running || threadRunningRef.current.has(chatId),
        });
        if (view.wakeParked !== undefined)
          cloudWakeStore.publish(
            chatId,
            view.wakeParked,
            view.actor?.capabilities.includes('PROMPT') ?? true,
          );
        if (view.agentTasks !== undefined) {
          cloudAgentTaskStore.publishRows(chatId, view.agentTasks.tasks);
          const mapped = projectMapperAgentTasks(
            v2SideEffectMapperStatesRef.current.get(chatId) ??
              createMapperState(),
            {
              workspaceLocalId: view.binding.workspaceLocalId,
              worktreeLocalId: view.binding.worktreeLocalId,
              chatId,
            },
            view.agentTasks,
          );
          v2SideEffectMapperStatesRef.current.set(chatId, mapped.state);
          for (const event of mapped.events)
            clientRef.current?.emitChatMessage(event);
        }
        cloudBackgroundWorkStore.publish(chatId, view.backgroundWork, {
          canExtend: view.actor?.capabilities.includes('PROMPT') ?? true,
        });
        setSharedSinceByChat((current) =>
          current[chatId] === view.sharedSince
            ? current
            : { ...current, [chatId]: view.sharedSince },
        );
        setSharedActorByChat((current) =>
          current[chatId] === view.actor
            ? current
            : { ...current, [chatId]: view.actor },
        );
        setProtocolVersionByChat((current) =>
          current[chatId] === 2 ? current : { ...current, [chatId]: 2 },
        );
        if (
          view.hostStatus === 'ready' &&
          !firstSendChatIdsRef.current.has(chatId)
        ) {
          setTranscriptPendingChatIds((current) =>
            current.includes(chatId)
              ? current.filter((pendingChatId) => pendingChatId !== chatId)
              : current,
          );
        }
      }
      const shareId = identity.sharedContainerId ?? null;
      if (view.hostStatus === 'revoked' && identity.sharedRecipient) {
        setTranscriptPendingChatIds((current) =>
          current.includes(chatId)
            ? current.filter((pendingChatId) => pendingChatId !== chatId)
            : current,
        );
        setLostSharedChatState((state) => {
          const current =
            state?.scope === streamIdentity ? state.containers : {};
          return current[chatId] === shareId
            ? state
            : {
                scope: streamIdentity,
                containers: { ...current, [chatId]: shareId },
              };
        });
      } else {
        setLostSharedChatState((state) => {
          if (state?.scope !== streamIdentity) return state;
          const current = state.containers;
          if (
            current[chatId] === undefined ||
            (view.hostStatus !== 'ready' &&
              (!identity.sharedRecipient || current[chatId] === shareId))
          )
            return state;
          const next = { ...current };
          delete next[chatId];
          return { scope: streamIdentity, containers: next };
        });
      }
      let bound = boundConversationsRef.current.get(chatId);
      if (
        bound !== undefined &&
        (bound.resource !== resource ||
          !sameConversationBinding(bound.view, view))
      ) {
        bound.queue.dispose({
          notifyLostHolds: !sameConversationBinding(bound.view, view),
        });
        bound = undefined;
      }
      if (bound?.resource !== resource) {
        const getView = (): ConversationPresentationView => {
          const known = boundConversationsRef.current.get(chatId);
          const knownView = known?.view ?? view;
          if (known !== undefined && known.resource !== resource) {
            return knownView;
          }
          const latest = resource.getSnapshot();
          return sameConversationBinding(latest, knownView)
            ? latest
            : knownView;
        };
        const getExecutionState = () => executionStateOfView(getView());
        const interrupt = createConversationV2ExecutionInterrupt({
          getState: getExecutionState,
          postInterrupt: (externalChatId, sourceKey) => {
            const connection = webCoreRef.current;
            return connection === null
              ? fetchJson(
                  `/cloud/chats/${encodeURIComponent(
                    externalChatId,
                  )}/turns/${encodeURIComponent(sourceKey)}/interrupt`,
                  { method: 'POST' },
                )
              : interruptTurnOverWebCore(connection, externalChatId, sourceKey);
          },
        });
        const queue = createConversationV2QueueCommands({
          commands: resource,
          getExecutionState,
          getState: () => queueCommandStateOf(getView()),
          uuid: () => crypto.randomUUID(),
          subscribe: (listener) =>
            resource.subscribe(() => {
              const current = boundConversationsRef.current.get(chatId);
              if (current?.resource !== resource) return;
              const latest = resource.getSnapshot();
              if (
                latest.hostStatus === 'revoked' ||
                !sameConversationBinding(current.view, latest)
              ) {
                current.queue.dispose({ notifyLostHolds: true });
                return;
              }
              current.view = latest;
              listener();
            }),
          onEditHoldLost: () => {
            if (
              !unmountedRef.current &&
              boundConversationsRef.current.get(chatId)?.resource === resource
            ) {
              setSendError(EDIT_HOLD_LOST_NOTICE);
            }
          },
        });
        bound = { resource, view, interrupt, queue };
        boundConversationsRef.current.set(chatId, bound);
      } else {
        bound.view = view;
      }

      if (
        view.hostStatus === 'ready' ||
        view.hostStatus === 'error' ||
        view.hostStatus === 'revoked'
      ) {
        const result =
          view.hostStatus === 'ready'
            ? bound
            : new Error(view.error ?? 'The conversation is unavailable.');
        for (const waiter of bindingWaitersRef.current.get(chatId) ?? []) {
          waiter(result);
        }
      }
      if (view.binding?.protocolVersion !== 2) return;

      const pendingTryItRequestId = peekPendingGuestSend(
        CHAT_SHELL_SESSION_ID,
      )?.tryItRequestId;
      for (const row of view.transcript) {
        if (row.canonical.clientRequestId !== undefined) {
          if (accountKey && streamIdentityRef.current === streamIdentity)
            settleTryItContinuationReceipt({
              accountKey,
              chatId: cloudExternalIdOf(chatId),
              requestId: row.canonical.clientRequestId,
            });
          if (row.canonical.clientRequestId === pendingTryItRequestId)
            acknowledgeGuestTryItReceipt(
              CHAT_SHELL_SESSION_ID,
              row.canonical.clientRequestId,
              accountKey,
            );
          v2UserMessageIdsRef.current.delete(row.canonical.clientRequestId);
          v2RecoveryTargetsRef.current.delete(row.canonical.clientRequestId);
        }
      }
      for (const { entry, refused } of v2FailureTracker.collect(
        view.localDeliveries,
      )) {
        if (accountKey && streamIdentityRef.current === streamIdentity) {
          const receipt = {
            accountKey,
            chatId: cloudExternalIdOf(chatId),
            requestId: entry.clientRequestId,
          };
          if (entry.status === 'uncertain')
            failTryItContinuationReceipt(receipt, true);
          else if (entry.status === 'failed')
            retireTryItContinuationReceipt(receipt);
        }
        if (entry.lastErrorCode === INSUFFICIENT_CREDITS_CODE) {
          const recovery = v2RecoveryTargetsRef.current.get(
            entry.clientRequestId,
          );
          setSendError(null);
          holdQueuedCredits(chatId);
          showCreditRecovery(
            chatId,
            'chat',
            recovery?.origin ?? 'queue',
            recovery?.draft,
          );
        } else if (refused) {
          setSendError(
            composerRefusalNotice(
              entry.lastErrorCode === MODEL_POLICY_BLOCKED_CODE
                ? MODEL_POLICY_BLOCKED_MESSAGE
                : entry.lastError,
            ),
          );
        } else if (entry.lastErrorCode === MODEL_POLICY_BLOCKED_CODE) {
          setSendError(MODEL_POLICY_BLOCKED_MESSAGE);
        } else {
          setSendError(deliveryFailureNotice(entry));
        }
      }
      conversationV2SendRefusals.observe(
        chatId,
        view.localDeliveries,
        (clientRequestId) => v2UserMessageIdsRef.current.get(clientRequestId),
      );
      const queuedMessages = projectConversationV2QueuedMessages(
        view,
        (clientRequestId) => v2UserMessageIdsRef.current.get(clientRequestId),
        bound.queue.isEditing,
      );
      patchShellState((state) => {
        const queued = patchShellStateWithQueuedMessages(
          state,
          chatId,
          queuedMessages,
        );
        return projectCloudChatSnapshot(queued, chatId, view);
      });

      const provisional = view.provisional;
      const provisionalKey =
        provisional === null
          ? null
          : `${provisional.turnId}:${provisional.executionGeneration}:${provisional.nextStreamIndex}`;
      const previousKey = v2ProvisionalKeysRef.current.get(chatId);
      if (provisional !== null && provisionalKey !== previousKey) {
        v2ProvisionalKeysRef.current.set(chatId, provisionalKey ?? '');
        clientRef.current?.emitChatMessage({
          scope: 'worktree',
          workspaceLocalId: view.binding.workspaceLocalId,
          worktreeLocalId: view.binding.worktreeLocalId,
          chatId,
          message: {
            messageId: `conversation-v2-provisional:${provisional.turnId}`,
            chatId,
            role: 'assistant',
            status: 'streaming',
            text: provisional.text,
            ...(provisional.reasoning === ''
              ? {}
              : {
                  parts: [reasoningPart(provisional.reasoning)],
                }),
            sourceKey: provisional.sourceKey,
            createdAtMs: Date.now(),
          },
        });
      }
      if (provisional !== null) {
        const seeded = seedProvisionalTools(
          v2SideEffectMapperStatesRef.current.get(chatId) ??
            createMapperState(),
          {
            workspaceLocalId: view.binding.workspaceLocalId,
            worktreeLocalId: view.binding.worktreeLocalId,
            chatId,
          },
          provisional,
          view.provisionalToolActivity ?? [],
        );
        if (seeded.events.length > 0) {
          v2SideEffectMapperStatesRef.current.set(chatId, seeded.state);
          for (const event of seeded.events) {
            clientRef.current?.emitChatMessage(event);
          }
        }
      } else if (previousKey !== undefined) {
        v2ProvisionalKeysRef.current.delete(chatId);
        setTranscriptEpochByChat((current) => ({
          ...current,
          [chatId]: (current[chatId] ?? 0) + 1,
        }));
      }
    },
    [
      accountKey,
      holdQueuedCredits,
      noteConversationLoadError,
      noteOlderPageError,
      streamIdentity,
      patchShellState,
      showCreditRecovery,
      v2FailureTracker,
    ],
  );

  const claimCapabilityStateVersion = useCallback(
    (chatId: string, version: number | undefined): boolean => {
      if (typeof version !== 'number') return false;
      const applied = capabilityStateVersionRef.current;
      const highest = applied.get(chatId);
      if (highest !== undefined && version < highest) return false;
      applied.set(chatId, version);
      return true;
    },
    [],
  );

  const onConversationTurnAccepted = useCallback(
    (chatId: string, result: ConversationSendReceipt): void => {
      if (
        accountKey &&
        streamIdentityRef.current === streamIdentity &&
        result.message.role === 'USER' &&
        result.message.id === result.turn.userMessageId &&
        result.message.clientRequestId === result.turn.clientRequestId
      ) {
        const requestId = result.turn.clientRequestId;
        const externalChatId = cloudExternalIdOf(chatId);
        settleTryItContinuationReceipt({
          accountKey,
          chatId: externalChatId,
          requestId,
        });
        if (
          peekGuestDraft(CHAT_SHELL_SESSION_ID)?.tryItLaunch?.chatId ===
          externalChatId
        )
          acknowledgeGuestTryItReceipt(
            CHAT_SHELL_SESSION_ID,
            requestId,
            accountKey,
          );
      }
      recordCloudTurnPhase(chatId, 'response_received', {
        acceptedMessageId: result.message.id,
      });
      const applied = result.capabilityBundles;
      if (
        applied !== undefined &&
        claimCapabilityStateVersion(chatId, result.capabilityBundleStateVersion)
      ) {
        noteCapabilityPruned(chatId, result.capabilityPruned);
        patchShellState((state) =>
          patchShellStateWithChatCapabilities(
            state,
            chatId,
            {
              selections: result.capabilitySelections,
              inheritedSelections: result.inheritedCapabilitySelections,
              defaultsRevision: result.capabilityDefaultsRevision,
              activeDigest: applied.activeBundle?.digest,
              pendingDigest: applied.pendingBundle?.digest,
              warnings: result.warnings,
              unavailable: readCapabilityUnavailable(
                result.capabilityUnavailable,
              ),
            },
            modelCatalogRef.current,
          ),
        );
      }
      setModelRoutingNotice((current) =>
        result.modelRoutingNotice === undefined
          ? current?.chatId === chatId
            ? null
            : current
          : { chatId, message: result.modelRoutingNotice },
      );
      const acceptedModelDefinitionId =
        typeof result.modelDefinitionId === 'string'
          ? result.modelDefinitionId
          : undefined;
      if (acceptedModelDefinitionId !== undefined) {
        modelByChatRef.current.set(chatId, acceptedModelDefinitionId);
      }
      if (
        acceptedModelDefinitionId === undefined &&
        result.modelSelectionMode === undefined
      ) {
        return;
      }
      patchShellState((state) => {
        const withModel =
          acceptedModelDefinitionId === undefined
            ? state
            : patchShellStateWithSentModel(
                state,
                chatId,
                acceptedModelDefinitionId,
                modelCatalogRef.current,
              );
        return result.modelSelectionMode === undefined
          ? withModel
          : patchShellStateWithChatModelSelectionMode(
              withModel,
              chatId,
              result.modelSelectionMode,
            );
      });
    },
    [
      accountKey,
      streamIdentity,
      claimCapabilityStateVersion,
      noteCapabilityPruned,
      patchShellState,
    ],
  );

  const removeConversationBinding = useCallback(
    (chatId: string, resource: ConversationHostBindingResource): void => {
      if (boundConversationsRef.current.get(chatId)?.resource === resource) {
        boundConversationsRef.current.get(chatId)?.queue.dispose();
        boundConversationsRef.current.delete(chatId);
      }
      for (const waiter of bindingWaitersRef.current.get(chatId) ?? []) {
        waiter(new ConversationBindingClosedError());
      }
      v2ProvisionalKeysRef.current.delete(chatId);
      v2SideEffectMapperStatesRef.current.delete(chatId);
      noteConversationLoadError(chatId, undefined);
      noteOlderPageError(chatId, null);
    },
    [noteConversationLoadError, noteOlderPageError],
  );

  const handleWebCoreTurnSettled = useCallback(
    (chatId: string, turn: CloudChatSettledTurn): void => {
      clientRef.current?.refreshChatFiles(chatId);
      const restHoldsTurn = clientRef.current?.isTurnActive(chatId) === true;
      turnEnd.webCore(chatId, turn.turnId, restHoldsTurn, turnEndReactions);
    },
    [turnEnd, turnEndReactions],
  );
  const handleWebCoreFilesChanged = useCallback((chatId: string): void => {
    refreshCloudChatFiles(
      shellStateRef.current?.chatSummaries,
      chatId,
      clientRef.current,
    );
  }, []);
  const observeConversationSideEffect = useCallback(
    (chatId: string, effect: ConversationHostSideEffect): void => {
      cloudInteractionStore.onStreamEvent(chatId, effect.event, effect.payload);
      if (readWireTaskId(effect.payload) !== undefined) return;
      const summary = shellStateRef.current?.chatSummaries.find(
        (candidate) => candidate.chatId === chatId,
      );
      if (effect.event === 'message.finish') {
        seedTitleUpgrade(chatId);
        collectTitleUpgrade(chatId, cloudExternalIdOf(chatId));
        collectWorktreeUpgrade(chatId);
      }
      if (effect.event === 'message.finish' && isRecord(effect.payload)) {
        const message = Reflect.get(effect.payload, 'message');
        if (isRecord(message)) {
          const parsed = parseCoreMessage(message);
          if (parsed.ok) answerRecorder.restFinish(chatId, parsed.value);
        }
      }
      const projectsSideEffect =
        effect.event === 'tool.call' ||
        effect.event === 'tool.result' ||
        (effect.event === 'harness.warning' &&
          keptSettingsWarningOf(effect.payload) === undefined) ||
        effect.event === 'harness.event';
      if (
        summary?.workspaceLocalId !== undefined &&
        summary.worktreeLocalId !== undefined &&
        (projectsSideEffect ||
          effect.event === 'message.start' ||
          effect.event === 'message.finish')
      ) {
        const current =
          v2SideEffectMapperStatesRef.current.get(chatId) ??
          createMapperState();
        const mapped = mapCoreFrame(
          current,
          {
            workspaceLocalId: summary.workspaceLocalId,
            worktreeLocalId: summary.worktreeLocalId,
            chatId,
          },
          parseWireFrame(effect.event, effect.payload),
          effect.streamToken,
        );
        v2SideEffectMapperStatesRef.current.set(chatId, mapped.state);
        if (projectsSideEffect) {
          for (const event of mapped.events) {
            clientRef.current?.emitChatMessage(event);
          }
        }
      }
      if (effect.event !== 'harness.event' || !isRecord(effect.payload)) {
        return;
      }
      if (
        effect.payload.kind === 'compaction' &&
        typeof effect.payload.tokensAfter === 'number'
      ) {
        recordCompactedContext(chatId, effect.payload.tokensAfter);
      }
    },
    [
      answerRecorder,
      collectTitleUpgrade,
      collectWorktreeUpgrade,
      recordCompactedContext,
      seedTitleUpgrade,
    ],
  );

  useEffect(() => {
    if (!client) return;
    return client.subscribe('chat.message', (event) => {
      const isActive = event.message.status === 'streaming';
      const isHarnessNotice =
        event.message.role === 'system' &&
        (event.message.messageId.includes(':harness-warning:') ||
          event.message.messageId.includes(':compaction:'));
      if (isActive) {
        const revisions = streamActivityRevisionByChatRef.current;
        revisions.set(event.chatId, (revisions.get(event.chatId) ?? 0) + 1);
      }
      if (isHarnessNotice) return;
      const debugRevisions = debugActivityRevisionByChatRef.current;
      debugRevisions.set(
        event.chatId,
        (debugRevisions.get(event.chatId) ?? 0) + 1,
      );
      const priorDebugActivity = debugActivityRef.current.get(event.chatId);
      debugActivityRef.current.set(event.chatId, {
        ...priorDebugActivity,
        ...(event.message.sourceKey
          ? { lastTurnId: event.message.sourceKey }
          : {}),
        ...(event.message.role === 'assistant'
          ? {
              activeTurnId: isActive ? event.message.sourceKey : undefined,
              streamSettled: !isActive,
            }
          : {}),
        ...(event.message.clientRequestId
          ? { latestClientRequestId: event.message.clientRequestId }
          : {}),
        ...(event.message.errorCode
          ? { latestErrorCode: event.message.errorCode }
          : {}),
        lastActivityAt: new Date(
          event.message.updatedAtMs ?? event.message.createdAtMs,
        ).toISOString(),
      });
      setStreamingActivity((current) => {
        const messageKey = JSON.stringify([
          event.chatId,
          event.message.messageId,
        ]);
        if (isActive) {
          if (current.liveMessages.has(messageKey)) return current;
          const liveMessages = new Map(current.liveMessages);
          liveMessages.set(messageKey, event);
          return { ...current, liveMessages };
        }

        const hasOptimisticActivity = current.optimisticPendingChatIds.includes(
          event.chatId,
        );
        if (!current.liveMessages.has(messageKey) && !hasOptimisticActivity) {
          return current;
        }

        const liveMessages = new Map(current.liveMessages);
        liveMessages.delete(messageKey);
        return {
          optimisticPendingChatIds: hasOptimisticActivity
            ? current.optimisticPendingChatIds.filter(
                (chatId) => chatId !== event.chatId,
              )
            : current.optimisticPendingChatIds,
          liveMessages,
        };
      });
    });
  }, [client]);

  useEffect(() => {
    if (!client) return;
    return () => {
      client.dispose();
    };
  }, [client]);

  const [fileCacheClient, setFileCacheClient] = useState(client);
  if (fileCacheClient !== client) {
    setFileCacheClient(client);
    setFileRoots([]);
    setFileTree({});
    setFileTreeTruncated({});
    setFileTreeRevisionByRoot({});
    setFileSavedCopies({});
  }
  useEffect(() => {
    clientRef.current = client;
    const sources = fileSourceByRootRef.current;
    const generations = fileLoadGenerationByCacheKeyRef.current;
    sources.clear();
    generations.clear();
    return () => {
      sources.clear();
      generations.clear();
    };
  }, [client]);

  useEffect(() => {
    unmountedRef.current = false;
    const provisioningAbort = new AbortController();
    provisioningAbortRef.current = provisioningAbort;
    const leaseRefreshTimers = leaseRefreshTimersRef.current;
    const forceTerminalWaiters = forceTerminalWaitersRef.current;
    const pendingQueueDrains = pendingQueueDrainsRef.current;
    const terminalStatusRequests = terminalStatusRequestsRef.current;
    const titleRefreshes = titleRefreshesRef.current;
    const worktreeRefreshes = worktreeRefreshesRef.current;
    const agentSessions = agentSessionByChatRef;
    const releaseHeldLeases = (event?: PageTransitionEvent): void => {
      if (event?.persisted === true) return;
      for (const chatId of [...leaseRefreshTimers.keys()]) {
        stopLeaseRefresh(chatId, true);
      }
    };
    window.addEventListener('pagehide', releaseHeldLeases);
    return (): void => {
      window.removeEventListener('pagehide', releaseHeldLeases);
      unmountedRef.current = true;
      provisioningAbort.abort();
      for (const controller of terminalStatusRequests.values())
        controller.abort();
      terminalStatusRequests.clear();
      for (const controller of titleRefreshes.values()) controller.abort();
      titleRefreshes.clear();
      for (const controller of worktreeRefreshes.values()) controller.abort();
      worktreeRefreshes.clear();
      for (const chatId of agentSessions.current.keys())
        clearCloudTurnTiming(chatId);
      releaseHeldLeases();
      for (const finish of forceTerminalWaiters.values()) {
        finish(new Error(CLOUD_FORCE_TERMINAL_TIMEOUT_MESSAGE));
      }
      forceTerminalWaiters.clear();
      pendingQueueDrains.clear();
      disarmReconciledOverview();
    };
  }, [disarmReconciledOverview, stopLeaseRefresh]);

  const publishFileRoots = useCallback(
    async (
      workspaceLocalId: string,
      worktreeLocalId: string,
      refreshSandboxAbsolutePath = false,
    ): Promise<void> => {
      const fileClient = clientRef.current ?? client;
      if (!fileClient) throw new Error('cloud file client is unavailable');
      if (refreshSandboxAbsolutePath) {
        const listedRoots = await listCloudFileRootsForShell(fileClient, {
          projectId: workspaceLocalId,
          worktreeId: worktreeLocalId,
        });
        const sandboxRootLocalId = listedRoots.find(
          (root) =>
            root.fileRootLocalId !== undefined &&
            isCloudSandboxFileRootId(root.fileRootLocalId),
        )?.fileRootLocalId;
        if (sandboxRootLocalId !== undefined) {
          try {
            await fileClient.query(
              'file.directory',
              {
                projectId: workspaceLocalId,
                worktreeId: worktreeLocalId,
                repoId: sandboxRootLocalId,
                relativeDir: '',
                wake: false,
              },
              { background: true },
            );
          } catch {}
        }
      }
      const roots = await listCloudFileRootsForShell(fileClient, {
        projectId: workspaceLocalId,
        worktreeId: worktreeLocalId,
      });
      const publishedIds = new Set(roots.map((root) => root.fileRootLocalId));
      for (const [rootId, source] of fileSourceByRootRef.current) {
        if (
          source.worktreeLocalId === worktreeLocalId &&
          !publishedIds.has(rootId)
        ) {
          invalidateFileSystemCache(rootId);
        }
      }
      setFileRoots((prev) => [
        ...prev.filter((root) => root.worktreeLocalId !== worktreeLocalId),
        ...roots,
      ]);
    },
    [client, invalidateFileSystemCache],
  );
  const relistedRootsRef = useRef(new Set<string>());
  useEffect(() => {
    const shell = shellStateRef.current;
    if (webCoreOnlineGeneration === null || shell === null) return;
    for (const { workspaceLocalId, worktreeLocalId } of cloudFileRootsToRelist(
      fileRoots,
      shell,
    )) {
      const key = `${String(webCoreOnlineGeneration)}|${worktreeLocalId}`;
      if (relistedRootsRef.current.has(key)) continue;
      relistedRootsRef.current.add(key);
      void publishFileRoots(workspaceLocalId, worktreeLocalId).catch(
        () => undefined,
      );
    }
  }, [webCoreOnlineGeneration, fileRoots, publishFileRoots]);

  const loadFileDirectory = useCallback(
    async (
      workspaceLocalId: string,
      worktreeLocalId: string,
      rootLocalId: string,
      relativeDir: string,
      wake: boolean,
    ): Promise<{
      errorCode?: string;
      errorDetails?: unknown;
      fileDirectoryDiscarded?: boolean;
    }> => {
      if (classifyCloudFileRootId(rootLocalId)?.kind !== 'sandbox') {
        throw new Error(`unknown cloud file root ${rootLocalId}`);
      }
      const fileClient = clientRef.current ?? client;
      if (!fileClient) throw new Error('cloud file client is unavailable');
      const generation = beginFileLoadGeneration(rootLocalId, relativeDir);
      const requestSequence = ++fileRequestSequenceRef.current;
      const cachedEpoch = fileSourceByRootRef.current.get(rootLocalId);
      let epoch: NonNullable<typeof cachedEpoch> = cachedEpoch ?? {
        worktreeLocalId,
        decisionSequence: 0,
      };
      if (!cachedEpoch) fileSourceByRootRef.current.set(rootLocalId, epoch);
      const isCurrent = () =>
        generation.isCurrentGeneration() &&
        fileSourceByRootRef.current.get(rootLocalId) === epoch &&
        !unmountedRef.current;
      const canSelectSource = (source: 'live' | 'saved'): boolean =>
        epoch?.source === source ||
        (wake && source === 'live') ||
        requestSequence >= (epoch?.decisionSequence ?? 0);
      const selectSource = (source: 'live' | 'saved'): void => {
        if (epoch?.source !== undefined && epoch.source !== source) {
          invalidateFileSystemCache(rootLocalId, generation.cacheKey);
          epoch = {
            source,
            worktreeLocalId,
            decisionSequence: requestSequence,
          };
          fileSourceByRootRef.current.set(rootLocalId, epoch);
        } else if (epoch) {
          epoch.source = source;
          epoch.decisionSequence = Math.max(
            epoch.decisionSequence,
            requestSequence,
          );
        }
      };
      const workspaceDir = cloudSandboxWorkspacePath(rootLocalId, relativeDir);
      const isWorkspaceRoot = cloudSandboxWorkspacePath(rootLocalId, '') === '';
      const decorate = (entries: readonly RemoteControlFileTreeNode[]) =>
        withSessionFolderTitles(
          entries,
          workspaceDir,
          shellStateRef.current?.chatSummaries ?? [],
          worktreeLocalId,
        );
      const publishSavedTree = (
        savedEpoch: NonNullable<typeof epoch>,
        treePromise: Promise<DeliverableTree>,
      ): void => {
        const ownsSavedDirectory = () =>
          generation.isCurrentGeneration() &&
          fileSourceByRootRef.current.get(rootLocalId) === savedEpoch &&
          !unmountedRef.current;
        void treePromise.then(
          (tree) => {
            if (!ownsSavedDirectory()) return;
            unstable_batchedUpdates(() => {
              setFileTree((prev) => ({
                ...prev,
                [generation.cacheKey]: decorate(
                  buildDeliverablesFallbackEntries(workspaceDir, tree),
                ),
              }));
              setSavedCopies(rootLocalId, {
                status: 'ready',
                hasSavedCopies: isWorkspaceRoot && tree.size > 0,
              });
            });
          },
          () => {
            if (savedEpoch.tree === treePromise) delete savedEpoch.tree;
            if (!ownsSavedDirectory()) return;
            setSavedCopies(rootLocalId, { status: 'error' });
          },
        );
      };
      if (epoch.source === 'saved' && epoch.tree) {
        publishSavedTree(epoch, epoch.tree);
      }
      try {
        const listing = await fileClient.query('file.directory', {
          projectId: workspaceLocalId,
          worktreeId: worktreeLocalId,
          repoId: rootLocalId,
          relativeDir,
          wake,
        });
        if (!isCurrent()) return { fileDirectoryDiscarded: true };
        if (relativeDir === '') {
          await publishFileRoots(workspaceLocalId, worktreeLocalId);
        }
        if (!isCurrent() || !canSelectSource('live'))
          return { fileDirectoryDiscarded: true };
        unstable_batchedUpdates(() => {
          selectSource('live');
          setSavedCopies(rootLocalId, null);
          setFileTree((prev) => ({
            ...prev,
            [generation.cacheKey]: decorate(
              listing.entries.map((entry) => ({
                name: entry.name,
                isDir: entry.type === 'directory',
                ...(entry.path === entry.name
                  ? {}
                  : { relativePath: entry.path }),
              })),
            ),
          }));
          setFileTreeTruncated((prev) => ({
            ...prev,
            [generation.cacheKey]: listing.truncated === true,
          }));
        });
        return {};
      } catch (error) {
        if (!isCurrent()) return { fileDirectoryDiscarded: true };
        if (
          error instanceof CloudFileRequestError &&
          error.status === 404 &&
          relativeDir !== '' &&
          (error.code === 'FILE_NOT_FOUND' || error.code === 'PATH_NOT_FOUND')
        ) {
          if (!canSelectSource('live')) return { fileDirectoryDiscarded: true };
          unstable_batchedUpdates(() => {
            const wasLive = epoch?.source === 'live';
            selectSource('live');
            if (!wasLive) {
              setSavedCopies(rootLocalId, null);
              setFileTree((prev) => ({ ...prev, [generation.cacheKey]: [] }));
              setFileTreeTruncated((prev) => ({
                ...prev,
                [generation.cacheKey]: false,
              }));
            }
          });
          throw error;
        }

        if (
          !(error instanceof CloudFileRequestError) ||
          error.status !== 409 ||
          !isSandboxNotAwakeCode(error.code)
        )
          throw error;
        if (!canSelectSource('saved')) return { fileDirectoryDiscarded: true };
        unstable_batchedUpdates(() => {
          selectSource('saved');
          setFileTree((prev) => ({ ...prev, [generation.cacheKey]: [] }));
          setFileTreeTruncated((prev) => ({
            ...prev,
            [generation.cacheKey]: false,
          }));
          setSavedCopies(rootLocalId, { status: 'loading' });
        });
        const savedEpoch = epoch;
        savedEpoch.tree ??= fetchDeliverableTree(
          deliverableTreeChatsOf(
            shellStateRef.current?.chatSummaries ?? [],
            worktreeLocalId,
          ),
          webCoreUnlessRefused(webCoreRef.current),
        );
        publishSavedTree(savedEpoch, savedEpoch.tree);
        return { errorCode: error.code, errorDetails: error.details };
      }
    },
    [
      beginFileLoadGeneration,
      client,
      invalidateFileSystemCache,
      publishFileRoots,
      setSavedCopies,
    ],
  );
  const fileRootsHydratedRevisionRef = useRef(0);
  const fileRootsAnsweredRevisionRef = useRef(0);
  useEffect(() => {
    if (
      fileRootsHydratedRevisionRef.current === bootstrapSettlementRevision &&
      fileRootsAnsweredRevisionRef.current === answeredFileSourceRevision
    )
      return;
    fileRootsHydratedRevisionRef.current = bootstrapSettlementRevision;
    fileRootsAnsweredRevisionRef.current = answeredFileSourceRevision;
    const rootsByWorktree = new Map(
      fileRoots.map((root) => [root.worktreeLocalId, root]),
    );
    for (const root of rootsByWorktree.values()) {
      if (
        root.workspaceLocalId === undefined ||
        root.worktreeLocalId === undefined
      )
        continue;
      void publishFileRoots(root.workspaceLocalId, root.worktreeLocalId).catch(
        () => {},
      );
    }
  }, [
    answeredFileSourceRevision,
    bootstrapSettlementRevision,
    fileRoots,
    publishFileRoots,
  ]);
  useEffect(() => {
    const gate = rebuildGateRef.current;
    if (!gate) return;
    rebuildGateRef.current = null;
    gate.release();
  }, [bootstrapSettlementRevision, client]);

  const chainCapabilitySave = useCallback(
    <T>(chatId: string, run: () => Promise<T>): Promise<T> => {
      createdCapabilitySelectionsRef.current.delete(chatId);
      return chainPerChat(capabilitySavesRef.current, chatId, run);
    },
    [],
  );

  const adoptCapabilitySaveResponse = useCallback(
    (chatId: string, result: CloudCapabilitiesResponse): void => {
      if (
        !claimCapabilityStateVersion(
          chatId,
          result.capabilityBundleStateVersion,
        )
      ) {
        return;
      }
      noteCapabilityPruned(chatId, result.capabilityPruned);
      patchShellState((state) =>
        patchShellStateWithChatCapabilities(
          state,
          chatId,
          {
            selections: result.capabilitySelections,
            inheritedSelections: result.inheritedCapabilitySelections,
            defaultsRevision: result.capabilityDefaultsRevision,
            activeDigest: result.capabilityBundles?.activeBundle?.digest,
            pendingDigest: result.capabilityBundles?.pendingBundle?.digest,
            warnings: result.warnings,
            unavailable: readCapabilityUnavailable(
              result.capabilityUnavailable,
            ),
          },
          modelCatalog,
        ),
      );
    },
    [
      claimCapabilityStateVersion,
      noteCapabilityPruned,
      patchShellState,
      modelCatalog,
    ],
  );

  const chatIdForWorktree = useCallback((worktreeLocalId: string): string => {
    const summaries = shellStateRef.current?.chatSummaries ?? [];
    const owner =
      summaries.find(
        (summary) =>
          summary.worktreeLocalId === worktreeLocalId && summary.active,
      ) ??
      summaries.find((summary) => summary.worktreeLocalId === worktreeLocalId);
    return owner?.chatId ?? worktreeLocalId;
  }, []);

  const adoptCreatedChat = useCallback(
    (
      workspaceExternalId: string,
      created: unknown,
      create: ChatCreate,
    ): ChatAdoption => {
      const chat = readChatSummary(created);
      const archive =
        chat === null ? undefined : retireIntoArchive(chat, create);
      if (archive !== undefined)
        return { kind: 'retired', outcome: archive.outcome };
      if (chat) debugCreatedChatsRef.current.set(chat.externalId, chat);
      const patched =
        chat !== null &&
        patchShellState((state) =>
          patchShellStateWithChat(
            state,
            workspaceExternalId,
            chat,
            modelCatalogRef.current,
          ),
        );
      if (!chat || !patched) {
        requestReload();
        return { kind: 'adopted' };
      }
      const revision = shellEntityMutationRevisionRef.current + 1;
      shellEntityMutationRevisionRef.current = revision;
      confirmedShellEntityMutationsRef.current.set(`chat:${chat.externalId}`, {
        revision,
        kind: 'chat',
        workspaceExternalId,
        chat,
      });
      agentSessionByChatRef.current.set(
        cloudChatLocalId(chat.externalId),
        chat.coreAgentSessionId,
      );
      if (chat.title === null)
        unnamedChatsRef.current.add(cloudChatLocalId(chat.externalId));
      const protocolVersion = isRecord(created)
        ? created.protocolVersion
        : undefined;
      if (protocolVersion === 1 || protocolVersion === 2) {
        const chatId = cloudChatLocalId(chat.externalId);
        setProtocolVersionByChat((current) => ({
          ...current,
          [chatId]: protocolVersion,
        }));
        if (protocolVersion === 1) requestReload();
      }
      return { kind: 'adopted' };
    },
    [patchShellState, requestReload, retireIntoArchive],
  );

  const settleCreatedChat = useCallback(
    async (
      workspaceExternalId: string,
      created: unknown,
      create: ChatCreate,
    ): Promise<'adopted' | 'archived'> => {
      const adoption = adoptCreatedChat(workspaceExternalId, created, create);
      create.release();
      if (adoption.kind === 'adopted') return 'adopted';
      if ((await adoption.outcome) === 'confirmed') return 'archived';
      await awaitRebuild();
      return 'adopted';
    },
    [adoptCreatedChat, awaitRebuild],
  );

  const pendingWorktreeCreationsRef = useRef(
    new Map<string, PendingWorktreeCreation>(),
  );
  const worktreeClaimsByChatRef = useRef(new Map<string, string>());
  const firstMessageRequestIdsRef = useRef(new Map<string, string>());
  const unconfirmedWorktreeRequestsRef = useRef(
    new Map<string, { intent: string; body: string }>(),
  );
  const worktreeCreatesInFlightRef = useRef(new Map<string, Promise<void>>());
  const unansweredWorktreeRevisionRef = useRef(Number.MIN_SAFE_INTEGER);
  const heldFirstMessageTextsRef = useRef(new Map<string, string>());
  const echoSentFirstMessage = useCallback(
    (
      workspaceExternalId: string,
      worktree: CloudWorktreeSummaryDto | null,
    ): void => {
      const message = worktree?.firstMessage;
      if (worktree == null || message == null || message.status !== 'sent')
        return;
      const chatId = cloudChatLocalId(message.chatId);
      clearOwnedSendError(`first-message:${worktree.externalId}`);
      if (creditRecoveryChatIdRef.current === chatId) {
        dismissCreditRecovery();
        setSendError((current) =>
          current === INSUFFICIENT_CREDITS_MESSAGE ? null : current,
        );
      }
      const text = heldFirstMessageTextsRef.current.get(message.chatId);
      if (text === undefined) return;
      heldFirstMessageTextsRef.current.delete(message.chatId);
      if (
        shellStateRef.current?.chatMessages.some(
          (entry) => entry.localChatId === chatId && entry.role === 'user',
        ) === true
      ) {
        return;
      }
      clientRef.current?.emitChatMessage({
        scope: 'worktree',
        workspaceLocalId: cloudWorkspaceLocalId(workspaceExternalId),
        worktreeLocalId: cloudWorktreeLocalId(worktree.externalId),
        chatId,
        message: {
          messageId:
            message.messageId ?? `cloud-first-message:${message.chatId}`,
          chatId,
          role: 'user',
          status: 'complete',
          text,
          promptSource: 'human',
          createdAtMs: Date.now(),
        },
      });
    },
    [clearOwnedSendError, dismissCreditRecovery],
  );

  const readCloudWorktreeCreation = useCallback(
    async (
      worktreeExternalId: string,
    ): Promise<WorktreeCreationAnswer | null | undefined> => {
      try {
        return (
          readWorktreeCreationAnswer(
            await requestWorktreeRead(
              webCoreUnlessRefused(webCoreRef.current),
              worktreeExternalId,
              AbortSignal.timeout(WORKTREE_CREATE_CONFIRM_TIMEOUT_MS),
            ),
          ) ?? undefined
        );
      } catch (error) {
        return error instanceof CloudRequestError && error.status === 404
          ? null
          : undefined;
      }
    },
    [],
  );

  const reportHeldFirstMessageRefusal = useCallback(
    (
      worktreeExternalId: string,
      chatExternalId: string,
      code: string = INSUFFICIENT_CREDITS_CODE,
      message: string = INSUFFICIENT_CREDITS_MESSAGE,
    ): void => {
      if (code === INSUFFICIENT_CREDITS_CODE) {
        setSendError(message);
        showCreditRecovery(cloudChatLocalId(chatExternalId), 'chat', 'create');
      }
      patchShellState((state) => ({
        ...state,
        worktrees: state.worktrees.map((row) =>
          row.localId !== cloudWorktreeLocalId(worktreeExternalId) ||
          row.cloudFirstMessage?.chatId !== chatExternalId ||
          !isPendingFirstMessage(row.cloudFirstMessage)
            ? row
            : {
                ...row,
                cloudFirstMessage: {
                  ...row.cloudFirstMessage,
                  error: { code, message },
                },
              },
        ),
      }));
    },
    [patchShellState, showCreditRecovery],
  );

  const dropUnansweredWorktreeRow = useCallback(
    (worktreeExternalId: string): void => {
      const worktreeLocalId = cloudWorktreeLocalId(worktreeExternalId);
      const shown = shellStateRef.current?.worktrees.find(
        (row) => row.localId === worktreeLocalId,
      );
      if (shown === undefined || (shown.cloudWorktreeRevision ?? 0) >= 0) {
        return;
      }
      worktreeRevisionFloorRef.current.delete(worktreeExternalId);
      confirmedShellEntityMutationsRef.current.delete(
        `worktree:${worktreeExternalId}`,
      );
      patchShellState((state) => ({
        ...state,
        worktrees: state.worktrees.filter(
          (row) => row.localId !== worktreeLocalId,
        ),
      }));
    },
    [patchShellState],
  );

  const abandonedWorktreeCreationsRef = useRef(new Set<string>());

  const followWorktreeCreation = useCallback(
    (input: {
      readonly workspaceExternalId: string;
      readonly worktreeExternalId: string;
      readonly chatExternalId?: string;
      readonly commandId?: string;
      readonly sidebarItemGroupId?: string;
      readonly create?: ChatCreate;
      readonly retryAfterSeconds?: number | null;
      readonly readFirst?: boolean;
      readonly read?: WorktreeCreationAnswer;
      readonly retryKey?: string;
    }): void => {
      const { workspaceExternalId, worktreeExternalId } = input;
      const worktreeLocalId = cloudWorktreeLocalId(worktreeExternalId);
      const workspaceLocalId = cloudWorkspaceLocalId(workspaceExternalId);
      const registry = pendingWorktreeCreationsRef.current;
      const following = registry.get(worktreeLocalId);
      if (following !== undefined) {
        if (input.retryKey !== undefined) following.retryKey = input.retryKey;
        if (input.commandId !== undefined) {
          following.commandIds.add(input.commandId);
        }
        input.create?.release();
        return;
      }
      abandonedWorktreeCreationsRef.current.delete(worktreeExternalId);
      const create =
        input.create ?? trackChatCreate({ workspaceLocalId, worktreeLocalId });
      const controller = new AbortController();
      let settle: PendingWorktreeCreation['settle'] = () => undefined;
      const chat = new Promise<string>((resolve, reject) => {
        settle = (outcome): void => {
          if ('chatId' in outcome) resolve(outcome.chatId);
          else reject(outcome.error);
        };
      });
      chat.catch(() => undefined);
      const pending: PendingWorktreeCreation = {
        retryKey: input.retryKey ?? crypto.randomUUID(),
        chatExternalId: input.chatExternalId,
        commandIds: new Set(
          input.commandId === undefined ? [] : [input.commandId],
        ),
        controller,
        chat,
        settle,
        create,
      };
      registry.set(worktreeLocalId, pending);
      let lastWorktree: CloudWorktreeSummaryDto | null = null;
      const isCurrent = (): boolean =>
        !unmountedRef.current &&
        !controller.signal.aborted &&
        registry.get(worktreeLocalId) === pending;
      const finish = (
        outcome: { readonly chatId: string } | { readonly error: Error },
      ): void => {
        if (registry.get(worktreeLocalId) !== pending) return;
        clearTimeout(deadline);
        registry.delete(worktreeLocalId);
        create.release();
        if (lastWorktree !== null) {
          worktreeLifecycleRef.current?.observeWorktree(lastWorktree);
        }
        if (accountKey !== undefined) {
          releaseCloudWorktreeCreateClaim(accountKey, worktreeExternalId);
        }
        if ('error' in outcome) {
          abandonedWorktreeCreationsRef.current.add(worktreeExternalId);
        }
        pending.settle(outcome);
      };
      const fail = (message: string, reload = false): void => {
        if (!isCurrent()) return;
        if (pending.commandIds.size > 0) {
          for (const commandId of pending.commandIds) {
            recordFailedCommand(commandId, message);
          }
        } else {
          reportOwnedSendError(message, `first-message:${worktreeExternalId}`);
        }
        finish({ error: new Error(message) });
        if (reload) requestReload();
        else if (lastWorktree !== null && lastWorktree.state === 'READY') {
          patchWorktreeRow(lastWorktree);
        }
      };
      const deadline = setTimeout(() => {
        fail(CLOUD_WORKTREE_CREATION_STALLED_MESSAGE, true);
        controller.abort();
      }, WORKTREE_CREATION_FOLLOW_LIMIT_MS);
      controller.signal.addEventListener(
        'abort',
        () => clearTimeout(deadline),
        { once: true },
      );
      const reportRefusal = (code: string, message: string): void => {
        const chatExternalId =
          input.chatExternalId ?? lastWorktree?.firstMessage?.chatId;
        if (chatExternalId !== undefined)
          reportHeldFirstMessageRefusal(
            worktreeExternalId,
            chatExternalId,
            code,
            message,
          );
      };
      const boundedRequest = async <Result>(
        timeoutMs: number,
        request: (signal: AbortSignal) => Promise<Result>,
      ): Promise<Result> => {
        const attempt = new AbortController();
        const abort = (): void => attempt.abort();
        controller.signal.throwIfAborted();
        controller.signal.addEventListener('abort', abort, { once: true });
        const timeout = setTimeout(abort, timeoutMs);
        try {
          return await request(attempt.signal);
        } finally {
          clearTimeout(timeout);
          controller.signal.removeEventListener('abort', abort);
        }
      };
      const readStatus = (): Promise<unknown> =>
        boundedRequest(WORKTREE_CREATION_STATUS_TIMEOUT_MS, (signal) =>
          requestWorktreeRead(
            webCoreUnlessRefused(webCoreRef.current),
            worktreeExternalId,
            signal,
          ),
        );
      const apply = async (
        answer: WorktreeCreationAnswer,
      ): Promise<'pending' | 'settled'> => {
        if (answer.blockedBy && answer.pending && answer.chat === null) {
          const blocked = answer.worktree;
          if (blocked === null) return 'pending';
          const projected = shellStateRef.current?.worktrees.find(
            (row) =>
              row.localId === worktreeLocalId &&
              row.workspaceLocalId === workspaceLocalId,
          );
          const latestRevision = Math.max(
            worktreeRevisionFloorRef.current.get(worktreeExternalId) ?? 0,
            projected?.cloudWorktreeRevision ?? 0,
            lastWorktree?.revision ?? 0,
          );
          const chatId = input.chatExternalId ?? blocked.firstMessage?.chatId;
          if (
            blocked.revision < latestRevision ||
            [blocked.firstMessage, projected?.cloudFirstMessage].some(
              (message) =>
                message != null &&
                (message.chatId !== chatId || !isPendingFirstMessage(message)),
            )
          ) {
            return 'pending';
          }
        }
        if (answer.worktree !== null) lastWorktree = answer.worktree;
        if (answer.chat !== null) {
          const adopted = readChatSummary(answer.chat);
          const chatId =
            adopted === null ? null : cloudChatLocalId(adopted.externalId);
          if (answer.worktree !== null) patchWorktreeRow(answer.worktree);
          echoSentFirstMessage(workspaceExternalId, answer.worktree);
          if (
            chatId !== null &&
            shellStateRef.current?.chatSummaries.some(
              (summary) => summary.chatId === chatId,
            ) === true
          ) {
            if (answer.worktree?.firstMessage?.status === 'sent') {
              clientRef.current?.resetStream(chatId, { keepTurnTiming: true });
              firstMessageHistoryReloadsRef.current.set(
                chatId,
                requestReload(),
              );
            }
            finish({ chatId });
            return 'settled';
          }
          const outcome = await settleCreatedChat(
            workspaceExternalId,
            answer.chat,
            create,
          );
          if (!isCurrent()) return 'settled';
          if (answer.worktree === null) requestReload();
          if (outcome === 'archived' || chatId === null) {
            finish({ error: new Error(CLOUD_TASK_PROJECT_ARCHIVED) });
            return 'settled';
          }
          armWorktreeUpgrade(chatId);
          finish({ chatId });
          if (input.sidebarItemGroupId !== undefined) {
            void refreshCloudGroups(workspaceLocalId);
          }
          return 'settled';
        }
        if (!answer.pending) {
          if (answer.worktree !== null && answer.worktree.state === 'FAILED') {
            patchWorktreeRow(answer.worktree);
            finish({
              error: new Error(
                answer.worktree.stateError?.message ??
                  CLOUD_WORKTREE_CREATION_FAILED_MESSAGE,
              ),
            });
          } else {
            fail(CLOUD_WORKTREE_FIRST_CHAT_UNAVAILABLE_MESSAGE);
          }
          return 'settled';
        }
        if (answer.worktree !== null && answer.worktree.state !== 'READY') {
          patchWorktreeRow(answer.worktree);
        }
        if (answer.blockedBy) {
          const message = {
            'own-key-compute-limit': ownKeyLimitMessage(null),
            'insufficient-credits': INSUFFICIENT_CREDITS_MESSAGE,
            'model-policy-blocked': MODEL_POLICY_BLOCKED_MESSAGE,
            'model-policy-denied':
              'You can’t use this model. Check your model access or pick another model.',
            'model-key-missing': CLOUD_WORKTREE_CREATION_KEY_MISSING_MESSAGE,
            'model-unavailable':
              'This model is unavailable. Pick another model.',
            'auto-routing-unavailable':
              'Automatic model selection is unavailable. Pick a model to continue.',
          }[answer.blockedBy];
          fail(message);
          reportRefusal(
            answer.blockedBy === 'insufficient-credits'
              ? INSUFFICIENT_CREDITS_CODE
              : answer.blockedBy,
            message,
          );
          return 'settled';
        }
        return 'pending';
      };
      const worktreePath = `/cloud/worktrees/${encodeURIComponent(
        worktreeExternalId,
      )}`;
      const run = async (): Promise<void> => {
        const startedAt = Date.now();
        if (input.read !== undefined) {
          if ((await apply(input.read)) === 'settled') return;
        } else if (input.readFirst === true) {
          const { retryKey } = pending;
          try {
            const read = readWorktreeCreationAnswer(await readStatus());
            if (!isCurrent()) return;
            if (
              retryKey === pending.retryKey &&
              read !== null &&
              (await apply(read)) === 'settled'
            )
              return;
          } catch (error) {
            if (!isCurrent()) return;
            if (
              retryKey === pending.retryKey &&
              error instanceof CloudRequestError &&
              [401, 403, 404].includes(error.status)
            ) {
              fail(CLOUD_WORKTREE_FIRST_CHAT_UNAVAILABLE_MESSAGE, true);
              return;
            }
          }
        }
        let retryAfterSeconds = input.retryAfterSeconds ?? null;
        const retryUntil = startedAt + WORKTREE_CREATION_RETRY_LIMIT_MS;
        let polling = false;
        for (let attempt = 0; ; attempt += 1) {
          let delay = worktreeCreationRetryDelayMs(attempt, retryAfterSeconds);
          if (!polling) delay = Math.min(delay, retryUntil - Date.now());
          if (!(await waitForDelay(delay, controller.signal))) return;
          if (!isCurrent()) return;
          const elapsed = Date.now() - startedAt;
          if (elapsed >= WORKTREE_CREATION_FOLLOW_LIMIT_MS) {
            fail(CLOUD_WORKTREE_CREATION_STALLED_MESSAGE, true);
            return;
          }
          const { retryKey } = pending;
          try {
            if (polling || elapsed >= WORKTREE_CREATION_RETRY_LIMIT_MS) {
              polling = true;
              const read = await readStatus();
              if (!isCurrent()) return;
              if (retryKey !== pending.retryKey) continue;
              const answer = readWorktreeCreationAnswer(read);
              if (answer !== null && (await apply(answer)) === 'settled')
                return;
              retryAfterSeconds = null;
              continue;
            }
            const connection = webCoreUnlessRefused(webCoreRef.current);
            const retried = await boundedRequest(
              WORKTREE_CREATION_RETRY_LIMIT_MS - elapsed,
              (signal) =>
                connection === null
                  ? fetchJsonAnswer<unknown>(`${worktreePath}/retry`, {
                      method: 'POST',
                      signal,
                    })
                  : requestWorktreeRetry(
                      connection,
                      worktreeExternalId,
                      retryKey,
                      signal,
                    ),
            );
            if (!isCurrent()) return;
            if (retryKey !== pending.retryKey) continue;
            const answer = readWorktreeCreationAnswer(retried.body);
            if (answer !== null && (await apply(answer)) === 'settled') return;
            retryAfterSeconds = retried.retryAfterSeconds;
          } catch (error) {
            if (!isCurrent()) return;
            if (retryKey !== pending.retryKey) continue;
            const failure = classifyWorktreeCreationRetryFailure(error);
            if (failure.kind === 'terminal') {
              fail(failure.message, failure.reload);
              if (error instanceof CloudRequestError && error.ownKeyLimit) {
                reportRefusal('own-key-compute-limit', failure.message);
              } else if (failure.missingKey) {
                reportRefusal('model-key-missing', failure.message);
              } else if (
                error instanceof CloudRequestError &&
                error.code &&
                !failure.reload
              ) {
                reportRefusal(error.code, failure.message);
              }
              return;
            }
            retryAfterSeconds = failure.retryAfterSeconds;
          }
        }
      };
      void run().catch(() => {
        fail(CLOUD_WORKTREE_CREATION_FAILED_MESSAGE);
      });
    },
    [
      accountKey,
      armWorktreeUpgrade,
      echoSentFirstMessage,
      patchWorktreeRow,
      recordFailedCommand,
      refreshCloudGroups,
      requestReload,
      settleCreatedChat,
      reportHeldFirstMessageRefusal,
      reportOwnedSendError,
      trackChatCreate,
    ],
  );

  const retryHeldFirstMessage = useCallback(
    async (worktreeLocalId: string, chatExternalId: string): Promise<void> => {
      const row = shellStateRef.current?.worktrees.find(
        (candidate) => candidate.localId === worktreeLocalId,
      );
      if (
        row?.cloudFirstMessage?.chatId !== chatExternalId ||
        row.cloudFirstMessage.status !== 'held' ||
        row.cloudFirstMessage.error?.code !== 'model-key-missing'
      )
        return;
      followWorktreeCreation({
        workspaceExternalId: cloudExternalIdOf(row.workspaceLocalId),
        worktreeExternalId: cloudExternalIdOf(worktreeLocalId),
        chatExternalId,
      });
      await pendingWorktreeCreationsRef.current.get(worktreeLocalId)?.chat;
    },
    [followWorktreeCreation],
  );

  const resolveSendChatId = useCallback(function resolve(
    chatId: string | null,
    worktreeLocalId: string | null,
    hasExplicitChatId: boolean,
  ): string | null | Promise<string> {
    const state = shellStateRef.current;
    const knownChat =
      chatId !== null &&
      state?.chatSummaries.some((summary) => summary.chatId === chatId) ===
        true;
    const chatExternalId = chatId === null ? null : cloudExternalIdOf(chatId);
    const provisionalWorktreeLocalId =
      chatExternalId === null
        ? null
        : worktreeLocalIdOfProvisionalChatId(chatExternalId);
    const pendingWorktreeLocalId =
      worktreeLocalId ?? provisionalWorktreeLocalId;
    const inFlight =
      pendingWorktreeLocalId === null
        ? undefined
        : worktreeCreatesInFlightRef.current.get(pendingWorktreeLocalId);
    if (inFlight !== undefined) {
      return inFlight.then(() => {
        const next = resolve(chatId, worktreeLocalId, hasExplicitChatId);
        if (next === null) {
          throw new Error(CLOUD_WORKTREE_FIRST_CHAT_UNAVAILABLE_MESSAGE);
        }
        return next;
      });
    }
    const pending =
      (pendingWorktreeLocalId === null
        ? undefined
        : pendingWorktreeCreationsRef.current.get(pendingWorktreeLocalId)) ??
      [...pendingWorktreeCreationsRef.current.values()].find(
        (candidate) =>
          chatExternalId !== null &&
          candidate.chatExternalId === chatExternalId,
      );
    if (
      pending !== undefined &&
      (chatId === null ||
        (!hasExplicitChatId && !knownChat) ||
        pending.chatExternalId === chatExternalId ||
        (provisionalWorktreeLocalId !== null &&
          provisionalWorktreeLocalId === pendingWorktreeLocalId))
    ) {
      return pending.chat;
    }
    if (provisionalWorktreeLocalId !== null) return null;
    if (pending !== undefined || knownChat) return chatId;
    if (
      worktreeLocalId !== null &&
      state !== null &&
      isCloudRepositoryWorktree(state, worktreeLocalId) &&
      !state.chatSummaries.some(
        (summary) => summary.worktreeLocalId === worktreeLocalId,
      )
    ) {
      return null;
    }
    return chatId;
  }, []);

  const followWorktreeCreationRef = useRef(followWorktreeCreation);
  useEffect(() => {
    followWorktreeCreationRef.current = followWorktreeCreation;
  }, [followWorktreeCreation]);

  useEffect(() => {
    if (!enabled || accountBootstrapShell === null) return;
    const targets = new Map<
      string,
      { readonly workspaceId: string; readonly chatId?: string }
    >();
    const readyWithoutChat = new Map<
      string,
      { readonly workspaceId: string; readonly chatId?: string }
    >();
    if (accountKey !== undefined) {
      for (const claim of readCloudWorktreeCreateClaims(accountKey)) {
        targets.set(claim.worktreeId, {
          workspaceId: claim.workspaceId,
          chatId: claim.chatId,
        });
      }
    }
    for (const workspace of accountBootstrapShell.workspaces) {
      if (workspace.executionKind !== 'REPOSITORY') continue;
      const withChats = new Set(
        workspace.chats.flatMap((chat) =>
          typeof chat.worktreeId === 'string' ? [chat.worktreeId] : [],
        ),
      );
      for (const worktree of workspace.worktrees ?? []) {
        const held = isPendingFirstMessage(worktree.firstMessage);
        if (
          worktree.lifecycle !== 'active' ||
          (withChats.has(worktree.externalId) && !held) ||
          targets.has(worktree.externalId)
        ) {
          continue;
        }
        const target = {
          workspaceId: workspace.externalId,
          ...(held && worktree.firstMessage != null
            ? { chatId: worktree.firstMessage.chatId }
            : {}),
        };
        if (held && worktree.firstMessage?.text != null) {
          heldFirstMessageTextsRef.current.set(
            worktree.firstMessage.chatId,
            worktree.firstMessage.text,
          );
        }
        if (worktree.state === 'CREATING') {
          targets.set(worktree.externalId, target);
        } else if (worktree.state === 'READY') {
          readyWithoutChat.set(worktree.externalId, target);
        }
      }
    }
    for (const [worktreeExternalId, target] of targets) {
      if (abandonedWorktreeCreationsRef.current.has(worktreeExternalId)) {
        continue;
      }
      followWorktreeCreationRef.current({
        workspaceExternalId: target.workspaceId,
        worktreeExternalId,
        ...(target.chatId === undefined
          ? {}
          : { chatExternalId: target.chatId }),
        readFirst: true,
      });
    }
    const controller = new AbortController();
    for (const [worktreeExternalId, target] of readyWithoutChat) {
      if (
        abandonedWorktreeCreationsRef.current.has(worktreeExternalId) ||
        pendingWorktreeCreationsRef.current.has(
          cloudWorktreeLocalId(worktreeExternalId),
        )
      ) {
        continue;
      }
      void requestWorktreeRead(
        webCoreUnlessRefused(webCoreRef.current),
        worktreeExternalId,
        controller.signal,
      ).then(
        (body) => {
          if (controller.signal.aborted) return;
          const read = readWorktreeCreationAnswer(body);
          if (read === null) return;
          if (!read.pending && read.chat === null) {
            abandonedWorktreeCreationsRef.current.add(worktreeExternalId);
            return;
          }
          followWorktreeCreationRef.current({
            workspaceExternalId: target.workspaceId,
            worktreeExternalId,
            ...(target.chatId === undefined
              ? {}
              : { chatExternalId: target.chatId }),
            read,
          });
        },
        () => undefined,
      );
    }
    return (): void => {
      controller.abort();
    };
  }, [accountKey, accountBootstrapShell, enabled]);

  useEffect(() => {
    const registry = pendingWorktreeCreationsRef.current;
    return (): void => {
      for (const pending of registry.values()) {
        pending.controller.abort();
        pending.create.release();
        pending.settle({
          error: new Error(CLOUD_WORKTREE_FIRST_CHAT_UNAVAILABLE_MESSAGE),
        });
      }
      registry.clear();
    };
  }, [enabled, accountKey]);

  const abandonWorktreeCreation = useCallback(
    (worktreeLocalId: string): void => {
      const registry = pendingWorktreeCreationsRef.current;
      const pending = registry.get(worktreeLocalId);
      if (pending === undefined) return;
      registry.delete(worktreeLocalId);
      pending.controller.abort();
      pending.create.release();
      abandonedWorktreeCreationsRef.current.add(
        cloudExternalIdOf(worktreeLocalId),
      );
      pending.settle({
        error: new Error(CLOUD_WORKTREE_FIRST_CHAT_UNAVAILABLE_MESSAGE),
      });
    },
    [],
  );
  useEffect(() => {
    worktreeCreationControlRef.current = {
      follow: (input): void => {
        const read =
          input.answer === undefined
            ? null
            : readWorktreeCreationAnswer(input.answer);
        followWorktreeCreation({
          workspaceExternalId: input.workspaceExternalId,
          worktreeExternalId: input.worktreeExternalId,
          retryAfterSeconds: input.retryAfterSeconds,
          ...(input.chatExternalId === undefined
            ? {}
            : { chatExternalId: input.chatExternalId }),
          ...(read === null ? {} : { read }),
          ...(input.retryKey === undefined ? {} : { retryKey: input.retryKey }),
        });
      },
      abandon: abandonWorktreeCreation,
      holds: (worktreeExternalId): boolean =>
        pendingWorktreeCreationsRef.current.has(
          cloudWorktreeLocalId(worktreeExternalId),
        ),
    };
  }, [abandonWorktreeCreation, followWorktreeCreation]);

  const worktreeLifecycleState = useCloudWorktreeLifecycle({
    enabled,
    accountKey,
    shellState,
    shellStateRef,
    listedWorkspaces: accountBootstrapShell?.workspaces ?? null,
    patchWorktreeRow,
    archiveOptimistically,
    awaitChatForks,
    purgeTerminalHistory,
    requestReload,
    reportFailure: reportOwnedSendError,
    clearFailure: clearOwnedSendError,
    archiveProject: archiveCloudWorkspace,
    creation: worktreeCreationControlRef,
    webCore: webCoreRef,
  });
  const {
    archiveRepositoryWorktree,
    observeWorktree,
    noteProjectArchiveRefusal,
    lifecycle: worktreeLifecycleActions,
    readWorktree: readKeptWorktreeDto,
  } = worktreeLifecycleState;
  useEffect(() => {
    worktreeLifecycleRef.current = {
      archiveRepositoryWorktree,
      observeWorktree,
      noteProjectArchiveRefusal,
      lifecycle: worktreeLifecycleActions,
      readWorktree: readKeptWorktreeDto,
    };
  }, [
    archiveRepositoryWorktree,
    noteProjectArchiveRefusal,
    observeWorktree,
    readKeptWorktreeDto,
    worktreeLifecycleActions,
  ]);

  const continueTerminalChatInOperation = useCallback(
    async (
      chatId: string,
      reloadAfter: boolean,
      submittedThinking?: {
        readonly value: ThinkingUpdate;
        readonly revision: number;
      },
      options?: {
        readonly sourceAgentSessionId: string;
        readonly beforeBindingReplace?: () => Promise<void>;
      },
    ): Promise<boolean> => {
      const externalId = cloudExternalIdOf(chatId);
      const terminal = terminalSessionsRef.current[externalId];
      const sourceAgentSessionId =
        options?.sourceAgentSessionId ?? terminal?.sourceAgentSessionId;
      if (sourceAgentSessionId === undefined) return false;
      setContinuingChatIds((current) =>
        current.includes(chatId) ? current : [...current, chatId],
      );
      terminalStatusRequestsRef.current.get(chatId)?.abort();
      const projectedSummary = shellStateRef.current?.chatSummaries.find(
        (summary) => summary.chatId === chatId,
      );
      const effectiveModelId =
        modelByChatRef.current.get(chatId) ??
        projectedSummary?.model ??
        defaultModelDefinitionId(modelCatalogRef.current);
      const supportsFastMode = modelCatalogRef.current.some(
        (option) =>
          option.id === effectiveModelId && option.supportsFastMode === true,
      );
      const requestedFastMode = fastModeByChatRef.current.has(chatId)
        ? fastModeByChatRef.current.get(chatId)
        : projectedSummary?.fastMode;
      const fastMode =
        requestedFastMode === undefined
          ? undefined
          : supportsFastMode && requestedFastMode;
      const thinkingRevisionAtStart =
        submittedThinking?.revision ??
        thinkingMutationRevisionByChatRef.current.get(chatId) ??
        0;
      const fastModeRevisionAtStart =
        fastModeMutationRevisionByChatRef.current.get(chatId) ?? 0;
      try {
        const continuedChat = readChatSummary(
          await forkChat(
            webCoreUnlessRefused(webCoreRef.current),
            webCoreChatTarget(shellStateRef.current, chatId),
            externalId,
            {
              mode: 'continue',
              sourceAgentSessionId,
              ...(fastMode === undefined ? {} : { fastMode }),
            },
          ),
        );
        if (continuedChat === null || continuedChat.externalId !== externalId) {
          throw new Error(CLOUD_CHAT_CONTINUE_FAILED_MESSAGE);
        }
        debugCreatedChatsRef.current.set(externalId, continuedChat);
        debugActivityRef.current.delete(chatId);
        const thinkingIsUnchanged =
          (thinkingMutationRevisionByChatRef.current.get(chatId) ?? 0) ===
          thinkingRevisionAtStart;
        const fastModeIsUnchanged =
          (fastModeMutationRevisionByChatRef.current.get(chatId) ?? 0) ===
          fastModeRevisionAtStart;
        if (continuedChat.modelDefinitionId === null) {
          modelByChatRef.current.delete(chatId);
        } else {
          modelByChatRef.current.set(chatId, continuedChat.modelDefinitionId);
        }
        if (thinkingIsUnchanged) {
          const thinkingLevel =
            submittedThinking === undefined
              ? continuedChat.thinkingLevel
              : submittedThinking.value;
          if (thinkingLevel === null || isThinkingSetting(thinkingLevel)) {
            thinkingByChatRef.current.set(
              chatId,
              thinkingLevel === null
                ? null
                : encodeThinkingSetting(thinkingLevel),
            );
          } else {
            thinkingByChatRef.current.delete(chatId);
          }
        }
        if (fastModeIsUnchanged && continuedChat.fastMode !== undefined) {
          fastModeByChatRef.current.set(chatId, continuedChat.fastMode);
        }
        patchShellState((state) => {
          const projectedThinking = state.chatSummaries.find(
            (summary) => summary.chatId === chatId,
          )?.thinkingLevel;
          let next = patchShellStateWithChatModel(
            state,
            chatId,
            continuedChat.modelDefinitionId,
            thinkingIsUnchanged
              ? submittedThinking === undefined
                ? continuedChat.thinkingLevel
                : submittedThinking.value
              : (projectedThinking ?? null),
          );
          if (fastModeIsUnchanged && continuedChat.fastMode !== undefined) {
            next = patchShellStateWithChatFastMode(
              next,
              chatId,
              continuedChat.fastMode,
            );
          }
          return next;
        });
        agentSessionByChatRef.current.set(
          chatId,
          continuedChat.coreAgentSessionId,
        );
        const remaining = { ...terminalSessionsRef.current };
        delete remaining[externalId];
        terminalSessionsRef.current = remaining;
        setTerminalSessionsByChat(remaining);
        clientRef.current?.resetStream(chatId);
        setSendError(null);
        const reloadRevision = reloadRevisionRef.current + 1;
        continuedReloadRevisionByChatRef.current.set(chatId, reloadRevision);
        continuedChatSummaryByChatRef.current.set(chatId, {
          ...continuedChat,
          ...(thinkingByChatRef.current.has(chatId)
            ? { thinkingLevel: thinkingByChatRef.current.get(chatId) ?? null }
            : {}),
          ...(fastModeByChatRef.current.has(chatId)
            ? { fastMode: fastModeByChatRef.current.get(chatId) ?? false }
            : {}),
        });
        if (accountKey !== undefined && authGeneration !== undefined) {
          await options?.beforeBindingReplace?.();
          const alreadyRediscovered =
            boundConversationsRef.current.get(chatId)?.view.hostStatus ===
            'error';
          const bound = await awaitConversationBinding(chatId);
          if (!alreadyRediscovered) await bound.resource.rediscover();
        }
        if (reloadAfter) {
          requestReload();
        }
        return true;
      } catch (error) {
        const message =
          error instanceof CloudRequestError && error.code !== null
            ? error.message
            : CLOUD_CHAT_CONTINUE_FAILED_MESSAGE;
        setSendError(message);
        if (message === CLOUD_CHAT_CONTINUE_FAILED_MESSAGE) {
          throw new Error(message);
        }
        throw error;
      } finally {
        setContinuingChatIds((current) =>
          current.filter((currentChatId) => currentChatId !== chatId),
        );
      }
    },
    [
      accountKey,
      authGeneration,
      awaitConversationBinding,
      patchShellState,
      requestReload,
    ],
  );

  const continueTerminalChat = useCallback(
    (chatId: string): Promise<void> =>
      chainChatOperation(chatId, async () => {
        await continueTerminalChatInOperation(chatId, true);
      }),
    [chainChatOperation, continueTerminalChatInOperation],
  );

  const forkTerminalChat = useCallback(
    (chatId: string): Promise<CloudForkTarget> => {
      const externalId = cloudExternalIdOf(chatId);
      const terminal = terminalSessionsRef.current[externalId];
      const sourceSummary = shellStateRef.current?.chatSummaries.find(
        (summary) => cloudExternalIdOf(summary.chatId) === externalId,
      );
      const operationChatId =
        sourceSummary?.chatId ?? cloudChatLocalId(externalId);
      const inFlight = forkInFlightByChatRef.current.get(operationChatId);
      if (inFlight !== undefined) return inFlight;
      const sourceAgentSessionId =
        terminal?.sourceAgentSessionId ??
        agentSessionByChatRef.current.get(operationChatId);
      const workspaceLocalId = sourceSummary?.workspaceLocalId;
      if (
        sourceAgentSessionId === undefined ||
        workspaceLocalId === undefined
      ) {
        return Promise.reject(new Error(CLOUD_FORK_FAILED_MESSAGE));
      }
      const sourceClaimKey = `${externalId}:${sourceAgentSessionId}`;
      let forkExternalId = forkClaimBySourceRef.current.get(sourceClaimKey);
      if (forkExternalId === undefined) {
        forkExternalId = crypto.randomUUID();
        forkClaimBySourceRef.current.set(sourceClaimKey, forkExternalId);
      }
      setForkPendingChatIds((current) =>
        current.includes(operationChatId)
          ? current
          : [...current, operationChatId],
      );
      const operation = chainChatOperation(operationChatId, async () => {
        const currentTerminal = terminalSessionsRef.current[externalId];
        const currentSourceAgentSessionId =
          currentTerminal?.sourceAgentSessionId ??
          agentSessionByChatRef.current.get(operationChatId);
        const currentSummary = shellStateRef.current?.chatSummaries.find(
          (summary) => cloudExternalIdOf(summary.chatId) === externalId,
        );
        if (
          currentSourceAgentSessionId !== sourceAgentSessionId ||
          currentSummary?.workspaceLocalId !== workspaceLocalId ||
          clientRef.current?.isTurnActive?.(operationChatId) === true
        ) {
          throw new Error('This chat changed before it could be forked.');
        }
        const sourceRow = currentSummary?.worktreeLocalId;
        const create = trackChatCreate({
          workspaceLocalId,
          ...(sourceRow !== undefined &&
          shellStateRef.current !== null &&
          isCloudRepositoryWorktree(shellStateRef.current, sourceRow)
            ? { worktreeLocalId: sourceRow }
            : {}),
        });
        try {
          const chat = await forkChat(
            webCoreUnlessRefused(webCoreRef.current),
            webCoreChatTarget(shellStateRef.current, operationChatId),
            externalId,
            {
              mode: 'branch',
              sourceAgentSessionId,
              externalId: forkExternalId,
            },
          );
          const forked = readChatSummary(chat);
          if (forked === null) throw new Error(CLOUD_FORK_FAILED_MESSAGE);
          forkClaimBySourceRef.current.delete(sourceClaimKey);
          if (
            (await settleCreatedChat(
              cloudExternalIdOf(workspaceLocalId),
              chat,
              create,
            )) === 'archived'
          ) {
            throw new Error(CLOUD_FORK_FAILED_MESSAGE);
          }
          requestReload();
          return {
            workspaceLocalId,
            worktreeLocalId: worktreeLocalIdOfChat(forked),
            chatId: cloudChatLocalId(forked.externalId),
          };
        } finally {
          create.release();
        }
      });
      const tracked = operation.finally(() => {
        if (forkInFlightByChatRef.current.get(operationChatId) !== tracked)
          return;
        forkInFlightByChatRef.current.delete(operationChatId);
        setForkPendingChatIds((current) =>
          current.filter((pendingChatId) => pendingChatId !== operationChatId),
        );
      });
      forkInFlightByChatRef.current.set(operationChatId, tracked);
      return tracked;
    },
    [chainChatOperation, requestReload, settleCreatedChat, trackChatCreate],
  );

  const projectCreatedWorkspace = useCallback(
    (read: CloudWorkspaceSummaryRead | null): void => {
      if (read !== null) {
        recordWorkspaceExecution(
          read.workspace.externalId,
          readCloudWorkspaceRowExecution(read.workspace),
        );
      }
      if (
        read === null ||
        !patchShellState((state) =>
          patchShellStateWithWorkspace(state, read.workspace, modelCatalog),
        )
      ) {
        requestReload();
        return;
      }
      const revision = shellEntityMutationRevisionRef.current + 1;
      shellEntityMutationRevisionRef.current = revision;
      confirmedShellEntityMutationsRef.current.set(
        `workspace:${read.workspace.externalId}`,
        { revision, kind: 'workspace', workspace: read.workspace },
      );
      if (read.hasUnreadableWorktrees) requestReload();
    },
    [modelCatalog, patchShellState, recordWorkspaceExecution, requestReload],
  );

  const repositoryCreatesRef = useRef(
    new Map<string, Promise<CloudWorkspaceCreateOutcome>>(),
  );

  const abandonRepositoryCreate = useCallback((): void => {
    if (accountKey !== undefined) clearRepositoryCreateDraft(accountKey);
  }, [accountKey]);

  const runRepositoryCreate = useCallback(
    (
      command: ReturnType<typeof readCloudRepositoryCreateCommand>,
    ): Promise<CloudWorkspaceCreateOutcome> => {
      const refuse = (
        code: Parameters<typeof cloudWorkspaceCreateRefusal>[0],
      ): Promise<CloudWorkspaceCreateOutcome> =>
        Promise.resolve({
          kind: 'failed-before-workspace',
          failure: cloudWorkspaceCreateRefusal(code),
        });
      if (command === null) return refuse('cloud-repository-request-invalid');
      if (!command.ok) return refuse(command.code);
      if (!enabled || accountKey === undefined || accountKey.trim() === '') {
        return refuse('cloud-repository-disabled');
      }
      const userKey = accountKey;
      const preparation = prepareCloudRepositoryCreate(
        command,
        readRepositoryCreateClaim(userKey),
        () => crypto.randomUUID(),
      );
      if (!preparation.ok) return refuse(preparation.code);
      const { request, claim } = preparation.prepared;
      writeRepositoryCreateDraft(userKey, {
        source: addProjectSourceOf(request.repository),
        claim,
      });
      const inFlight = repositoryCreatesRef.current.get(request.externalId);
      if (inFlight !== undefined) return inFlight;
      const run = (async (): Promise<CloudWorkspaceCreateOutcome> => {
        let answer: Awaited<ReturnType<typeof requestCloudRepositoryCreate>>;
        try {
          answer = await requestCloudRepositoryCreate(
            request,
            provisioningAbortRef.current?.signal,
            webCoreUnlessRefused(webCoreRef.current),
          );
        } catch (error) {
          const outcome = cloudWorkspaceCreateFailureOutcome(
            cloudWorkspaceCreateFailureFromError(error),
          );
          if (outcome.kind === 'failed-with-workspace') {
            recordWorkspaceExecution(outcome.workspaceId, {
              executionKind: 'REPOSITORY',
              repository: null,
            });
            requestReload();
          }
          return outcome;
        }
        const created = readWorkspaceSummary(answer.workspace);
        const workspaceId = created?.workspace.externalId ?? request.externalId;
        if (created === null) {
          recordWorkspaceExecution(workspaceId, {
            executionKind: 'REPOSITORY',
            repository: null,
          });
        }
        projectCreatedWorkspace(created);
        const outcome = cloudRepositoryCreateAnswerOutcome(
          workspaceId,
          answer.repository,
          answer.retryAfterSeconds,
        );
        if (outcome.kind === 'ready') {
          clearRepositoryCreateDraftForClaim(userKey, request.externalId);
        }
        return outcome;
      })().finally(() => {
        repositoryCreatesRef.current.delete(request.externalId);
      });
      repositoryCreatesRef.current.set(request.externalId, run);
      return run;
    },
    [
      accountKey,
      enabled,
      projectCreatedWorkspace,
      recordWorkspaceExecution,
      requestReload,
    ],
  );

  const createRepositoryWorkspace = useCallback(
    (
      payload: CloudWorkspaceCreateCommandPayload,
    ): Promise<CloudWorkspaceCreateOutcome> =>
      runRepositoryCreate(readCloudRepositoryCreateCommand({ ...payload })),
    [runRepositoryCreate],
  );

  const workspaceExternalIdFor = useCallback(
    (workspaceLocalId: string | null): string | null => {
      const localId =
        workspaceLocalId ??
        baseShellState?.workspaces.find(
          (workspace) => workspace.sharedFrom !== true,
        )?.localId ??
        null;
      return localId === null ? null : cloudExternalIdOf(localId);
    },
    [baseShellState],
  );

  const sendCommand = useCallback(
    async (
      request: CloudCommandRequest,
    ): Promise<SubmitBrowserRemoteControlCommandResponse> => {
      const commandId = crypto.randomUUID();
      const payload: Record<string, unknown> = isRecord(request.payload)
        ? request.payload
        : {};
      if (request.type !== 'portal.state.request') {
        disarmReconciledOverview();
      }
      const implicitModelForWorkspace = (
        workspaceExternalId: string,
      ): string | undefined => {
        const catalog = modelCatalogRef.current;
        const saved = shellStateRef.current?.workspaces.find(
          (workspace) =>
            workspace.localId === cloudWorkspaceLocalId(workspaceExternalId),
        )?.defaultModelDefinitionId;
        const projectDefault = catalog.find(
          (option) =>
            option.id === saved && option.libraryEligibility !== 'locked',
        )?.id;
        return unlockedImplicitModel(
          catalog,
          projectDefault ??
            policyFallbackModelRef.current ??
            defaultModelDefinitionId(catalog),
        );
      };
      const modelBody = (
        workspaceExternalId: string,
      ): { modelDefinitionId?: string } => {
        const pinned = implicitModelForWorkspace(workspaceExternalId);
        return pinned === undefined ? {} : { modelDefinitionId: pinned };
      };
      const worktreeLocalId =
        request.target?.worktreeLocalId ??
        (typeof payload.worktreeId === 'string' ? payload.worktreeId : null);
      const workspaceLocalId =
        request.target?.workspaceLocalId ??
        (typeof payload.projectId === 'string'
          ? payload.projectId
          : typeof payload.workspaceId === 'string'
            ? payload.workspaceId
            : null);
      const addressedChatId =
        typeof payload.chatId === 'string'
          ? toCloudChatLocalId(payload.chatId)
          : worktreeLocalId === null
            ? null
            : chatIdForWorktree(worktreeLocalId);
      const sendChatId =
        request.type === 'portal.chat.send' ||
        request.type === 'portal.chat.set_model'
          ? resolveSendChatId(
              addressedChatId,
              worktreeLocalId,
              typeof payload.chatId === 'string',
            )
          : addressedChatId;
      const chatId =
        sendChatId instanceof Promise ? await sendChatId : sendChatId;
      const executionRefusal = (
        targetWorkspaceLocalId: string | null,
      ): SubmitBrowserRemoteControlCommandResponse | null => {
        if (targetWorkspaceLocalId === null) return null;
        const execution = workspaceExecutionRef.current.get(
          targetWorkspaceLocalId,
        );
        return execution === undefined ||
          isCloudWorkspaceExecutionAvailable(execution)
          ? null
          : commandError(
              commandId,
              CLOUD_WORKSPACE_EXECUTION_UNAVAILABLE_MESSAGE,
            );
      };
      const worktreeCreationRefusal = (
        targetWorkspaceLocalId: string,
      ): SubmitBrowserRemoteControlCommandResponse | null => {
        const execution = workspaceExecutionRef.current.get(
          targetWorkspaceLocalId,
        );
        const refusal =
          execution === undefined
            ? null
            : cloudWorktreeCreationRefusal(execution, {
                cloudGitEnabled,
                worktreeCreationAvailable,
              });
        return refusal === null ? null : commandError(commandId, refusal);
      };
      const isRepositoryProject = (targetWorkspaceLocalId: string): boolean =>
        workspaceExecutionRef.current.get(targetWorkspaceLocalId)
          ?.executionKind === 'REPOSITORY';

      if (request.type === 'portal.chat.send') {
        const chatOwner = shellStateRef.current?.chatSummaries.find(
          (summary) => summary.chatId === chatId,
        );
        const sendWorkspaceLocalId =
          workspaceLocalId ?? chatOwner?.workspaceLocalId ?? null;
        const sendWorktreeLocalId =
          worktreeLocalId ?? chatOwner?.worktreeLocalId ?? null;
        const dispatch = sendCommandRef.current;
        const emptyRepositoryRow =
          chatId === null &&
          sendWorktreeLocalId !== null &&
          shellStateRef.current !== null &&
          isCloudRepositoryWorktree(
            shellStateRef.current,
            sendWorktreeLocalId,
          ) &&
          !shellStateRef.current.chatSummaries.some(
            (summary) => summary.worktreeLocalId === sendWorktreeLocalId,
          );
        if (
          emptyRepositoryRow &&
          dispatch !== null &&
          client &&
          sendWorkspaceLocalId !== null &&
          sendWorktreeLocalId !== null &&
          typeof payload.text === 'string'
        ) {
          const { startedChatId: requestedChatId, ...firstPayload } = payload;
          const startedChatId = toCloudChatLocalId(
            typeof requestedChatId === 'string'
              ? requestedChatId
              : crypto.randomUUID(),
          );
          const target = {
            workspaceLocalId: sendWorkspaceLocalId,
            worktreeLocalId: sendWorktreeLocalId,
          };
          const started = await dispatch({
            type: 'portal.chat.create_tab',
            target,
            payload: { chatId: startedChatId },
          });
          if (started.error !== undefined) return started;
          const startedChatOpen = (): boolean =>
            shellStateRef.current?.chatSummaries.some(
              (summary) => summary.chatId === startedChatId,
            ) === true;
          if (accountKey !== undefined && authGeneration !== undefined) {
            for (
              let attempt = 1;
              attempt <= STARTED_CHAT_BINDING_ATTEMPTS;
              attempt += 1
            ) {
              const closed = await awaitConversationBinding(startedChatId).then(
                () => false,
                (error: unknown) =>
                  error instanceof ConversationBindingClosedError,
              );
              if (!closed || !startedChatOpen()) break;
            }
          }
          if (!startedChatOpen()) {
            return commandError(commandId, CONVERSATION_BINDING_CLOSED_MESSAGE);
          }
          const sent = await dispatch({
            type: 'portal.chat.send',
            target,
            payload: { ...firstPayload, chatId: startedChatId },
          });
          return sent.error === undefined
            ? { ...sent, chatId: startedChatId }
            : sent;
        }
        if (
          !client ||
          !chatId ||
          sendWorkspaceLocalId === null ||
          sendWorktreeLocalId === null ||
          typeof payload.text !== 'string'
        ) {
          return commandError(commandId, 'no chat');
        }
        const sendRefusal = executionRefusal(sendWorkspaceLocalId);
        if (sendRefusal !== null) return sendRefusal;
        const sendText: string = payload.text;
        const submissionTiming = cloudSubmissionTiming(payload) ?? {
          startedAt: performance.now(),
          requestId: commandId,
          scenario: 'send' as const,
        };
        return chainChatOperation(chatId, async () => {
          await awaitRebuild();
          const directDispatch = directDispatchPayloadsRef.current.has(payload);
          const text = typeof payload.text === 'string' ? payload.text : '';
          const workspaceFileReferences = workspaceFileReferencesForMessage(
            payload.fileReferences,
          );
          const uploadedAttachments =
            isRecord(payload) && Array.isArray(payload.cloudAttachments)
              ? payload.cloudAttachments.filter(isReadyCloudAttachment)
              : [];
          const resolveAttachmentRefs = (value: unknown) =>
            resolveCloudAttachmentReferences(
              cloudExternalIdOf(chatId),
              value,
            ).catch((error: unknown) => {
              setSendError(
                error instanceof Error
                  ? error.message
                  : "Couldn't load mentioned attachments. Try again.",
              );
              throw error;
            });
          const mentionedAttachments = await resolveAttachmentRefs(
            payload.fileReferences,
          );
          let cloudAttachments = Array.from(
            new Map(
              [...uploadedAttachments, ...mentionedAttachments].map(
                (attachment) => [attachment.attachmentId, attachment],
              ),
            ).values(),
          );
          if (cloudAttachments.length > CLOUD_ATTACHMENTS_MAX_PER_MESSAGE) {
            const message = `Attach or mention up to ${CLOUD_ATTACHMENTS_MAX_PER_MESSAGE} files per message.`;
            setSendError(message);
            throw new Error(message);
          }
          const refreshCloudAttachments = async (): Promise<void> => {
            if (cloudAttachments.length === 0) return;
            cloudAttachments = Array.from(
              await resolveAttachmentRefs(
                cloudAttachments.map((attachment) => ({
                  kind: 'cloud-attachment',
                  absolutePath: cloudAttachmentReferenceAbsolutePath(
                    attachment.attachmentId,
                  ),
                })),
              ),
            );
          };
          const currentAttachmentSessionId =
            agentSessionByChatRef.current.get(chatId);
          if (
            currentAttachmentSessionId !== undefined &&
            cloudAttachments.some((attachment) => {
              const sourceSessionId = cloudAttachmentSourceSessionId(
                attachment.source,
              );
              return (
                sourceSessionId !== null &&
                sourceSessionId !== currentAttachmentSessionId
              );
            })
          ) {
            await refreshCloudAttachments();
          }
          const sendPayload: RemoteControlChatSendPayload = {
            ...payload,
            projectId: sendWorkspaceLocalId,
            worktreeId: sendWorktreeLocalId,
            chatId,
            text: sendText,
            cloudAttachments,
          };
          const conversation =
            accountKey === undefined || authGeneration === undefined
              ? undefined
              : await awaitConversationBinding(chatId);
          const conversationV2 =
            conversation?.view.binding?.protocolVersion === 2
              ? conversation
              : undefined;
          const draft = peekGuestDraft(CHAT_SHELL_SESSION_ID);
          const sourceChatId = draft?.tryItLaunch?.continuationSourceChatId;
          const continuation = sourceChatId
            ? readTryItContinuation(sourceChatId)
            : null;
          const replacementRetry =
            continuation !== null &&
            continuation.requestId === submissionTiming.requestId &&
            continuation.destinationChatId === cloudExternalIdOf(chatId) &&
            ownsStagedTryItDraft(continuation, draft, accountKey);
          if (conversationV2 === undefined)
            return commandError(
              commandId,
              conversation?.view.binding?.protocolVersion === 1
                ? `${OLDER_FORMAT_CHAT_NOTICE_COPY.title}.`
                : 'The conversation is unavailable.',
            );
          terminalStatusRequestsRef.current.get(chatId)?.abort();
          beginCloudTurnTiming(chatId, {
            ...submissionTiming,
            agentSessionId: agentSessionByChatRef.current.get(chatId),
            scenario: directDispatch ? 'queued' : submissionTiming.scenario,
          });
          recordCloudTurnPhase(chatId, 'user_submit');
          const pluginSelections = isRecord(payload.pluginSelections)
            ? payload.pluginSelections
            : undefined;
          if (
            pluginSelections !== undefined &&
            createdCapabilitySelectionsRef.current.get(chatId) !==
              capabilitySelectionsKey(pluginSelections)
          ) {
            const staged = await chainCapabilitySave(chatId, () =>
              saveChatCapabilities(
                webCoreRef.current,
                shellStateRef.current,
                chatId,
                pluginSelections,
                { [CLOUD_TURN_REQUEST_ID_HEADER]: submissionTiming.requestId },
              ),
            );
            recordCloudTurnPhase(chatId, 'capabilities_staged');
            if (staged !== null) adoptCapabilitySaveResponse(chatId, staged);
          }
          createdCapabilitySelectionsRef.current.delete(chatId);
          await capabilitySavesRef.current.get(chatId);
          const sentAtMs = Date.now();
          const payloadModel =
            isRecord(payload) && typeof payload.model === 'string'
              ? payload.model
              : undefined;
          const projectedSummary = shellStateRef.current?.chatSummaries.find(
            (summary) => summary.chatId === chatId,
          );
          const projectedModel = projectedSummary?.model;
          const modelDefinitionId =
            modelByChatRef.current.get(chatId) ??
            payloadModel ??
            projectedModel ??
            policyFallbackModelRef.current;
          const payloadThinking = payloadThinkingUpdate(payload);
          const rememberedThinking = thinkingByChatRef.current.get(chatId);
          const selectedModel = projectedSummary?.availableModels?.find(
            (option) => option.id === modelDefinitionId,
          );
          const fastModeModel =
            selectedModel ??
            (modelDefinitionId === undefined
              ? projectedSummary?.availableModels?.find(
                  (option) => option.isDefault === true,
                )
              : undefined);
          const requestedModelDefinitionId =
            selectedModel === undefined ||
            selectedModel.libraryEligibility === 'locked'
              ? undefined
              : modelDefinitionId;
          const thinkingLevel = payloadThinking.present
            ? payloadThinking.value
            : rememberedThinking !== undefined
              ? rememberedThinking
              : selectedModel?.supportedThinkingLevels?.length === 0
                ? null
                : undefined;
          const submittedFastMode = payloadFastMode(payload);
          const rememberedFastMode = fastModeByChatRef.current.get(chatId);
          const fastMode =
            submittedFastMode !== undefined
              ? fastModeModel?.supportsFastMode === true && submittedFastMode
              : rememberedFastMode !== undefined
                ? fastModeModel?.supportsFastMode === true && rememberedFastMode
                : projectedSummary?.fastMode !== undefined
                  ? fastModeModel?.supportsFastMode === true &&
                    projectedSummary.fastMode
                  : undefined;
          if (modelDefinitionId !== undefined) {
            modelByChatRef.current.set(chatId, modelDefinitionId);
          }
          if (fastMode !== undefined) {
            fastModeByChatRef.current.set(chatId, fastMode);
          }
          recordCloudTurnPhase(chatId, 'request_started');
          const sharedRecipient = sharedRecipientChatIdsRef.current.has(chatId);
          const retryTryItRequestId =
            (payload.retryTryItContinuation === true || replacementRetry) &&
            conversationV2.resource
              .getSnapshot()
              .localDeliveries.some(
                (entry) =>
                  entry.clientRequestId === submissionTiming.requestId &&
                  (entry.status === 'failed' ||
                    (replacementRetry && entry.status === 'uncertain')),
              )
              ? submissionTiming.requestId
              : undefined;
          const clientRequestId = conversationV2.resource.send({
            requestId: submissionTiming.requestId,
            content:
              isRecord(payload) && 'content' in payload
                ? payload.content
                : text,
            ...(sharedRecipient || requestedModelDefinitionId === undefined
              ? {}
              : { modelDefinitionId: requestedModelDefinitionId }),
            ...(sharedRecipient || thinkingLevel === undefined
              ? {}
              : { thinkingEffort: thinkingLevel }),
            ...(sharedRecipient || fastMode === undefined ? {} : { fastMode }),
            ...(sharedRecipient || cloudAttachments.length === 0
              ? {}
              : { cloudAttachments }),
            ...(sharedRecipient || workspaceFileReferences.length === 0
              ? {}
              : { fileReferences: workspaceFileReferences }),
          });
          if (retryTryItRequestId !== undefined)
            conversationV2.resource.retry(retryTryItRequestId);
          viewerAuthoredRequestIdsRef.current.add(clientRequestId);
          if (typeof payload.userMessageId === 'string') {
            v2UserMessageIdsRef.current.set(
              clientRequestId,
              payload.userMessageId,
            );
          }
          if (unnamedChatsRef.current.delete(chatId)) {
            const placeholder = shellStateRef.current?.chatSummaries.find(
              (summary) => summary.chatId === chatId,
            )?.title;
            if (placeholder !== undefined) {
              pendingTitleUpgradesRef.current.set(chatId, placeholder);
            }
          }
          v2RecoveryTargetsRef.current.set(clientRequestId, {
            origin: 'queue',
            draft: {
              target: { kind: 'chat', chatId },
              text: sendPayload.text,
              fileReferences: cloudFileReferencesForEditor(
                sendPayload.fileReferences,
              ),
              ...(sendPayload.model === undefined
                ? {}
                : { modelId: sendPayload.model }),
            },
          });
          patchShellState((state) =>
            patchShellStateWithChatActivity(state, chatId, sentAtMs),
          );
          if (modelDefinitionId !== undefined) {
            patchShellState((state) =>
              patchShellStateWithSentModel(
                state,
                chatId,
                modelDefinitionId,
                modelCatalog,
              ),
            );
          }
          recordCompletedCommand(commandId);
          return {
            commandId,
            queuedWhileReconnecting: false,
            result: { optimisticEchoOwnedByHost: true },
          };
        }).finally(() => settleFirstSendChat(chatId));
      }

      if (request.type === 'portal.workspace.create') {
        const repositoryCommand = readCloudRepositoryCreateCommand(payload);
        if (repositoryCommand !== null) {
          const outcome = await runRepositoryCreate(repositoryCommand);
          if (outcome.kind === 'ready' || outcome.kind === 'pending') {
            recordCompletedCommand(commandId);
          }
          return cloudWorkspaceCreateCommandResponse(commandId, outcome);
        }
        const name =
          typeof payload.name === 'string' ? payload.name.trim() : '';
        if (name.length === 0) {
          return commandError(commandId, 'a project name is required');
        }
        const firstWorkspaceOnly = payload.firstWorkspaceOnly === true;
        const blueprintExternalId =
          typeof payload.blueprintExternalId === 'string'
            ? payload.blueprintExternalId
            : null;
        const blueprintContentHash =
          typeof payload.blueprintContentHash === 'string'
            ? payload.blueprintContentHash
            : null;
        const blueprintSeedKind: 'curated' | 'shared' =
          payload.blueprintSeed === 'shared' ? 'shared' : 'curated';
        const blueprintSeed =
          blueprintExternalId !== null && blueprintContentHash !== null
            ? {
                blueprintExternalId,
                blueprintContentHash,
                blueprintSeed: blueprintSeedKind,
              }
            : null;
        const blueprintSeedKey =
          blueprintSeed === null
            ? 'empty'
            : `${blueprintSeed.blueprintSeed}:${blueprintSeed.blueprintExternalId}:${blueprintSeed.blueprintContentHash}`;
        const ownerOrganizationId =
          typeof payload.ownerOrganizationId === 'string' &&
          payload.ownerOrganizationId.length > 0
            ? payload.ownerOrganizationId
            : null;
        const ownerKey = ownerOrganizationId ?? 'personal';
        const previousClaim = workspaceCreateClaimRef.current;
        const externalId = firstWorkspaceOnly
          ? null
          : previousClaim?.name === name &&
              previousClaim.blueprintSeedKey === blueprintSeedKey &&
              previousClaim.ownerKey === ownerKey
            ? previousClaim.externalId
            : crypto.randomUUID();
        if (externalId !== null) {
          workspaceCreateClaimRef.current = {
            name,
            blueprintSeedKey,
            ownerKey,
            externalId,
          };
        }
        const provisioningSignal = provisioningAbortRef.current?.signal;
        const provisioningCaller = firstWorkspaceOnly
          ? 'background'
          : 'foreground';
        const webCore = webCoreUnlessRefused(webCoreRef.current);
        const body: { workspace: unknown } = servesWorkspaceCreate(webCore)
          ? await retryWhileProvisioning(
              async () => {
                const { workspaceId } = await createCoworkWorkspaceOverWebCore(
                  webCore,
                  {
                    name,
                    externalId,
                    firstWorkspaceOnly,
                    blueprint: blueprintSeed,
                    ownerOrganizationId,
                  },
                );
                return {
                  workspace: workspaceId === null ? null : { workspaceId },
                };
              },
              provisioningCaller,
              provisioningSignal ?? null,
            )
          : await fetchJsonWhileProvisioning<{ workspace: unknown }>(
              '/cloud/workspaces',
              provisioningCaller,
              {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  name,
                  ...(externalId === null ? {} : { externalId }),
                  ...(firstWorkspaceOnly ? { firstWorkspaceOnly: true } : {}),
                  ...(blueprintSeed ?? {}),
                  ...(ownerOrganizationId === null
                    ? {}
                    : { ownerOrganizationId }),
                }),
                ...(provisioningSignal === undefined
                  ? {}
                  : { signal: provisioningSignal }),
              },
            );
        workspaceCreateClaimRef.current = null;
        const created = readWorkspaceSummary(body.workspace);
        if (firstWorkspaceOnly && body.workspace === null) {
          recordCompletedCommand(commandId);
          return {
            commandId,
            queuedWhileReconnecting: false,
            result: { declined: true },
          };
        }
        projectCreatedWorkspace(created);
        recordCompletedCommand(commandId);
        const createdWorkspaceId =
          created?.workspace.externalId ??
          (isRecord(body.workspace) &&
          typeof body.workspace.workspaceId === 'string'
            ? body.workspace.workspaceId
            : externalId);
        return {
          commandId,
          queuedWhileReconnecting: false,
          ...(createdWorkspaceId === null
            ? {}
            : { result: { workspaceId: createdWorkspaceId } }),
        };
      }

      if (request.type === 'portal.worktree.create') {
        const workspaceExternalId = workspaceExternalIdFor(workspaceLocalId);
        if (!workspaceExternalId) {
          return commandError(commandId, 'no cloud project');
        }
        const taskWorkspaceLocalId = cloudWorkspaceLocalId(workspaceExternalId);
        const taskRefusal =
          executionRefusal(taskWorkspaceLocalId) ??
          worktreeCreationRefusal(taskWorkspaceLocalId);
        if (taskRefusal !== null) return taskRefusal;
        const claimedChatId =
          typeof payload.chatId === 'string' && payload.chatId.length > 0
            ? cloudExternalIdOf(toCloudChatLocalId(payload.chatId))
            : undefined;
        const selectedModel =
          typeof payload.model === 'string' ? payload.model : undefined;
        const autoSelected = payload.modelSelectionMode === 'auto';
        const modelDefinitionId =
          selectedModel ?? implicitModelForWorkspace(workspaceExternalId);
        const fastModeSupported =
          modelCatalogRef.current.find(
            (option) => option.id === modelDefinitionId,
          )?.supportsFastMode === true;
        const fastMode = fastModeSupported
          ? (payloadFastMode(payload) ?? false)
          : undefined;
        const payloadThinking = payloadThinkingUpdate(payload);
        const thinkingLevel = payloadThinking.present
          ? payloadThinking.value
          : undefined;
        const sidebarItemGroupId =
          typeof payload.sidebarItemGroupId === 'string'
            ? payload.sidebarItemGroupId
            : undefined;
        const recordCreatedSelections = (
          chatExternalId: string,
          created: unknown,
        ): void => {
          const createdSelections =
            isRecord(created) && isRecord(created.capabilitySelections)
              ? created.capabilitySelections
              : isRecord(payload.pluginSelections) &&
                  !(
                    isRecord(created) && created.capabilityBundles !== undefined
                  ) &&
                  capabilitySelectionsKey(payload.pluginSelections) ===
                    capabilitySelectionsKey({})
                ? payload.pluginSelections
                : undefined;
          if (createdSelections !== undefined) {
            createdCapabilitySelectionsRef.current.set(
              toCloudChatLocalId(chatExternalId),
              capabilitySelectionsKey(createdSelections),
            );
          }
        };

        if (isRepositoryProject(taskWorkspaceLocalId)) {
          const chatClaim =
            claimedChatId !== undefined && isUuid(claimedChatId)
              ? claimedChatId
              : crypto.randomUUID();
          const worktreeClaim =
            worktreeClaimsByChatRef.current.get(chatClaim) ??
            crypto.randomUUID();
          worktreeClaimsByChatRef.current.set(chatClaim, worktreeClaim);
          const createdWorktreeLocalId = cloudWorktreeLocalId(worktreeClaim);
          const firstMessageText = payloadFirstMessageText(payload);
          const firstMessage =
            firstMessageText === null
              ? undefined
              : {
                  text: firstMessageText,
                  clientRequestId:
                    firstMessageRequestIdsRef.current.get(chatClaim) ??
                    crypto.randomUUID(),
                };
          const createIntent = JSON.stringify([
            workspaceExternalId,
            firstMessageText,
            selectedModel ?? null,
            autoSelected,
            thinkingLevel ?? null,
            payloadFastMode(payload) ?? null,
            payload.pluginSelections ?? null,
            sidebarItemGroupId ?? null,
          ]);
          const unconfirmed =
            unconfirmedWorktreeRequestsRef.current.get(chatClaim);
          if (
            unconfirmed !== undefined &&
            unconfirmed.intent !== createIntent
          ) {
            return {
              ...commandError(
                commandId,
                'This task is still being confirmed. Try the original submission again before changing it.',
              ),
              result: { firstMessageUnconfirmed: true },
            };
          }
          if (firstMessage !== undefined) {
            firstMessageRequestIdsRef.current.set(
              chatClaim,
              firstMessage.clientRequestId,
            );
            heldFirstMessageTextsRef.current.set(chatClaim, firstMessage.text);
          }
          const createBody =
            unconfirmed?.body ??
            JSON.stringify({
              externalId: worktreeClaim,
              checkout: { kind: 'new-branch' },
              chatId: chatClaim,
              ...(sidebarItemGroupId === undefined
                ? {}
                : { sidebarItemGroupId }),
              ...(autoSelected || modelDefinitionId === undefined
                ? {}
                : { modelDefinitionId }),
              ...(autoSelected ? { modelSelectionMode: 'AUTO' } : {}),
              ...(thinkingLevel === undefined ? {} : { thinkingLevel }),
              ...(payload.pluginSelections === undefined
                ? {}
                : { pluginSelections: payload.pluginSelections }),
              ...(fastMode === undefined ? {} : { fastMode }),
              ...(firstMessage === undefined ? {} : { firstMessage }),
            });
          if (firstMessage !== undefined) {
            unconfirmedWorktreeRequestsRef.current.set(chatClaim, {
              intent: createIntent,
              body: createBody,
            });
          }
          const create = trackChatCreate({
            workspaceLocalId: taskWorkspaceLocalId,
            worktreeLocalId: createdWorktreeLocalId,
          });
          let followed = false;
          let settleInFlight: (() => void) | undefined;
          if (firstMessage !== undefined) {
            patchWorktreeRow(
              unansweredWorktreeRow(
                workspaceExternalId,
                worktreeClaim,
                ++unansweredWorktreeRevisionRef.current,
                {
                  chatId: chatClaim,
                  text: firstMessage.text,
                  status: 'held',
                  error: null,
                },
              ),
            );
            worktreeCreatesInFlightRef.current.set(
              createdWorktreeLocalId,
              new Promise<void>((resolve) => {
                settleInFlight = resolve;
              }),
            );
          }
          const createSignal =
            firstMessage === undefined
              ? null
              : AbortSignal.timeout(WORKTREE_CREATE_REQUEST_TIMEOUT_MS);
          try {
            let answer: WorktreeCreationAnswer | null = null;
            let retryAfterSeconds: number | null = null;
            try {
              const created = await retryWhileProvisioning(
                () => {
                  const connection = webCoreUnlessRefused(webCoreRef.current);
                  return connection === null ||
                    !worktreeCreateFitsWebCore(workspaceExternalId, createBody)
                    ? fetchJsonAnswer<unknown>(
                        worktreesPathFor(workspaceExternalId),
                        {
                          method: 'POST',
                          headers: {
                            'Content-Type': 'application/json',
                            ...WEB_CLIENT_SURFACE_HEADERS,
                          },
                          body: createBody,
                          ...(createSignal === null
                            ? {}
                            : { signal: createSignal }),
                        },
                      )
                    : createWorktreeOverWebCore(
                        connection,
                        workspaceExternalId,
                        createBody,
                        createSignal,
                      );
                },
                'background',
                createSignal,
              );
              answer = readWorktreeCreationAnswer(created.body);
              if (firstMessage !== undefined && answer === null)
                throw new Error(CLOUD_TASK_CREATE_FAILED_MESSAGE);
              retryAfterSeconds = created.retryAfterSeconds;
            } catch (error) {
              if (
                error instanceof CloudRequestError &&
                error.code === 'cloud-worktree-provisioning-in-progress'
              ) {
                retryAfterSeconds = error.retryAfterSeconds;
              } else {
                const held =
                  firstMessage === undefined
                    ? null
                    : await readCloudWorktreeCreation(worktreeClaim);
                if (held?.worktree != null) {
                  unconfirmedWorktreeRequestsRef.current.delete(chatClaim);
                  if (
                    isInsufficientCreditsRefusal(error) &&
                    held.chat === null
                  ) {
                    patchWorktreeRow(held.worktree);
                    reportHeldFirstMessageRefusal(worktreeClaim, chatClaim);
                    abandonedWorktreeCreationsRef.current.add(worktreeClaim);
                    recordCompletedCommand(commandId);
                    return {
                      commandId,
                      queuedWhileReconnecting: false,
                      result: {
                        id: createdWorktreeLocalId,
                        pending: true,
                        firstMessageHeld: true,
                      },
                    };
                  }
                  patchWorktreeRow(held.worktree);
                  if (
                    held.worktree.state !== 'CREATING' &&
                    held.worktree.state !== 'READY'
                  ) {
                    recordCompletedCommand(commandId);
                    return {
                      commandId,
                      queuedWhileReconnecting: false,
                      result: {
                        id: createdWorktreeLocalId,
                        pending: true,
                        firstMessageHeld: true,
                      },
                    };
                  }
                  answer = held;
                } else if (
                  (held !== undefined || isConversationV2Unavailable(error)) &&
                  (firstMessage === undefined ||
                    (unconfirmed === undefined &&
                      isDefiniteWorktreeCreateRefusal(error)))
                ) {
                  unconfirmedWorktreeRequestsRef.current.delete(chatClaim);
                  dropUnansweredWorktreeRow(worktreeClaim);
                  if (
                    isInsufficientCreditsRefusal(error) &&
                    payload.creditRecoveryIntent === 'new-task'
                  ) {
                    setSendError(null);
                    showCreditRecovery(
                      cloudChatLocalId(chatClaim),
                      'new-task',
                      'create',
                      undefined,
                      undefined,
                      error,
                    );
                    return commandError(
                      commandId,
                      INSUFFICIENT_CREDITS_MESSAGE,
                    );
                  }
                  if (firstMessage !== undefined) {
                    return commandError(
                      commandId,
                      error instanceof CloudRequestError
                        ? cloudWorktreeActionFailureCopy(error)
                        : CLOUD_TASK_CREATE_FAILED_MESSAGE,
                    );
                  }
                  throw error;
                } else {
                  return {
                    ...commandError(
                      commandId,
                      "Couldn't confirm this task was created. Try again to check it.",
                    ),
                    result: { firstMessageUnconfirmed: true },
                  };
                }
              }
            }
            if (creditRecoveryChatIdRef.current !== null) {
              dismissCreditRecovery();
            }
            unconfirmedWorktreeRequestsRef.current.delete(chatClaim);
            recordCreatedSelections(chatClaim, answer?.chat ?? null);
            if (answer !== null && answer.chat !== null) {
              if (answer.worktree !== null) patchWorktreeRow(answer.worktree);
              echoSentFirstMessage(workspaceExternalId, answer.worktree);
              const settled = await settleCreatedChat(
                workspaceExternalId,
                answer.chat,
                create,
              );
              if (answer.worktree === null) requestReload();
              if (settled === 'archived') {
                return commandError(commandId, CLOUD_TASK_PROJECT_ARCHIVED);
              }
              const adopted = readChatSummary(answer.chat);
              if (adopted !== null) {
                armWorktreeUpgrade(cloudChatLocalId(adopted.externalId));
              }
              if (sidebarItemGroupId !== undefined) {
                await refreshCloudGroups(taskWorkspaceLocalId);
              }
              recordCompletedCommand(commandId);
              return {
                commandId,
                queuedWhileReconnecting: false,
                result: {
                  id: createdWorktreeLocalId,
                  ...(firstMessage === undefined
                    ? {}
                    : { firstMessageHeld: true }),
                },
              };
            }
            if (
              answer !== null &&
              answer.worktree !== null &&
              answer.worktree.state !== 'READY'
            ) {
              patchWorktreeRow(answer.worktree);
            }
            if (accountKey !== undefined) {
              recordCloudWorktreeCreateClaim(accountKey, {
                workspaceId: workspaceExternalId,
                worktreeId: worktreeClaim,
                chatId: chatClaim,
              });
            }
            followWorktreeCreation({
              workspaceExternalId,
              worktreeExternalId: worktreeClaim,
              chatExternalId: chatClaim,
              commandId,
              retryAfterSeconds,
              ...(answer === null ? {} : { read: answer }),
              ...(sidebarItemGroupId === undefined
                ? {}
                : { sidebarItemGroupId }),
              create,
            });
            followed = true;
            recordCompletedCommand(commandId);
            return {
              commandId,
              queuedWhileReconnecting: false,
              result: {
                id: createdWorktreeLocalId,
                pending: true,
                ...(firstMessage === undefined
                  ? {}
                  : { firstMessageHeld: true }),
              },
            };
          } finally {
            if (!followed) create.release();
            worktreeCreatesInFlightRef.current.delete(createdWorktreeLocalId);
            settleInFlight?.();
          }
        }

        const create = trackChatCreate({
          workspaceLocalId: cloudWorkspaceLocalId(workspaceExternalId),
        });
        try {
          let created: Awaited<ReturnType<typeof createChat>>;
          const createModelId = autoSelected ? undefined : modelDefinitionId;
          try {
            const connection = webCoreUnlessRefused(webCoreRef.current);
            created = await retryWhileProvisioning(
              () =>
                createChat(
                  connection,
                  workspaceExternalId,
                  {
                    ...(claimedChatId === undefined
                      ? {}
                      : { externalId: claimedChatId }),
                    ...(typeof payload.sidebarItemGroupId === 'string'
                      ? { sidebarItemGroupId: payload.sidebarItemGroupId }
                      : {}),
                    ...(createModelId === undefined
                      ? {}
                      : { modelDefinitionId: createModelId }),
                    ...(autoSelected
                      ? { modelSelectionMode: 'AUTO' as const }
                      : {}),
                    ...(thinkingLevel === undefined ? {} : { thinkingLevel }),
                    ...(payload.pluginSelections === undefined
                      ? {}
                      : { pluginSelections: payload.pluginSelections }),
                    ...(fastMode === undefined ? {} : { fastMode }),
                  },
                  WEB_CLIENT_SURFACE_HEADERS,
                ),
              'background-workspace-sandbox',
              null,
            );
          } catch (error) {
            if (
              isInsufficientCreditsRefusal(error) &&
              payload.creditRecoveryIntent === 'new-task'
            ) {
              setSendError(null);
              showCreditRecovery(
                cloudChatLocalId(claimedChatId ?? workspaceExternalId),
                'new-task',
                'create',
                undefined,
                undefined,
                error,
              );
              return commandError(commandId, INSUFFICIENT_CREDITS_MESSAGE);
            }
            const recovery =
              selectedModel === undefined && !autoSelected
                ? null
                : modelLibraryRecoveryOf(error);
            if (recovery !== null) {
              onModelLibraryRefusalRef.current?.({
                recovery,
                ...(selectedModel === undefined
                  ? {}
                  : { modelId: selectedModel }),
              });
            }
            throw error;
          }
          const chat = created.chat;
          const createdSummary = readChatSummary(chat);
          if (!isRecord(chat) || createdSummary === null)
            throw new Error(CLOUD_TASK_CREATE_FAILED_MESSAGE);
          if (created.itemGroups !== undefined) {
            const workspaceLocalId = cloudWorkspaceLocalId(workspaceExternalId);
            applyCloudGroups(
              workspaceLocalId,
              cloudItemGroupStateSchema.parse(created.itemGroups),
            );
            publishCloudItemGroupChange(workspaceLocalId);
          }
          if (creditRecoveryChatIdRef.current !== null) {
            dismissCreditRecovery();
          }
          const createdSelections = isRecord(chat.capabilitySelections)
            ? chat.capabilitySelections
            : isRecord(payload.pluginSelections) &&
                chat.capabilityBundles === undefined &&
                capabilitySelectionsKey(payload.pluginSelections) ===
                  capabilitySelectionsKey({})
              ? payload.pluginSelections
              : undefined;
          if (createdSelections !== undefined) {
            createdCapabilitySelectionsRef.current.set(
              toCloudChatLocalId(createdSummary.externalId),
              capabilitySelectionsKey(createdSelections),
            );
          }
          if (
            (await settleCreatedChat(workspaceExternalId, chat, create)) ===
            'archived'
          ) {
            return commandError(commandId, CLOUD_TASK_PROJECT_ARCHIVED);
          }
          if (payloadFirstMessageText(payload) !== null) {
            const createdChatId = toCloudChatLocalId(createdSummary.externalId);
            firstSendChatIdsRef.current.add(createdChatId);
            setTranscriptPendingChatIds((current) =>
              current.includes(createdChatId)
                ? current
                : [...current, createdChatId],
            );
            setTimeout(
              () => settleFirstSendChat(createdChatId),
              FIRST_SEND_PENDING_MAX_MS,
            );
          }
          recordCompletedCommand(commandId);
          return {
            commandId,
            queuedWhileReconnecting: false,
            result: { id: cloudWorktreeLocalId(createdSummary.externalId) },
          };
        } finally {
          create.release();
        }
      }

      if (request.type === 'portal.chat.close_tab') {
        if (typeof payload.chatId !== 'string' || chatId === null)
          return commandError(commandId, 'no cloud chat');
        const summary = shellStateRef.current?.chatSummaries.find(
          (chat) => chat.chatId === chatId,
        );
        if (!summary) {
          recordCompletedCommand(commandId);
          return { commandId, queuedWhileReconnecting: false };
        }
        if (workspaceLocalId !== summary.workspaceLocalId)
          return commandError(commandId, 'cloud chat project mismatch');
        if (
          clientRef.current?.isTurnActive(chatId) ||
          followUpQueue().hasPending(chatId)
        )
          return commandError(commandId, 'cloud chat is busy');
        await awaitChatForks([chatId]);
        const connection = webCoreUnlessRefused(webCoreRef.current);
        const target = webCoreChatTarget(shellStateRef.current, chatId);
        try {
          await archiveOptimistically(
            {
              url: `/cloud/chats/${encodeURIComponent(cloudExternalIdOf(chatId))}?scope=tab`,
              method: 'DELETE',
              ...(connection === null ||
              target === null ||
              !servesTabClose(connection)
                ? {}
                : {
                    send: () => closeChatOverWebCore(connection, target, 'tab'),
                  }),
            },
            [chatId],
            { kind: 'closed-chat', chatId },
          );
          confirmedShellEntityMutationsRef.current.delete(
            `chat:${cloudExternalIdOf(chatId)}`,
          );
        } catch {
          const message = "Couldn't close the cloud chat. Try again.";
          setSendError(message);
          return commandError(commandId, message);
        }
        if (
          summary.workspaceLocalId !== undefined &&
          summary.worktreeLocalId !== undefined &&
          isRepositoryProject(summary.workspaceLocalId)
        ) {
          await publishFileRoots(
            summary.workspaceLocalId,
            summary.worktreeLocalId,
          );
        }
        if (
          summary.workspaceLocalId !== undefined &&
          isRepositoryProject(summary.workspaceLocalId) &&
          (shellStateRef.current?.workspaces.find(
            (workspace) => workspace.localId === summary.workspaceLocalId,
          )?.itemGroups?.length ?? 0) > 0
        ) {
          void refreshCloudGroups(summary.workspaceLocalId);
        }
        recordCompletedCommand(commandId);
        return { commandId, queuedWhileReconnecting: false };
      }

      if (request.type === 'portal.chat.create_tab') {
        if (!worktreeLocalId) {
          return commandError(commandId, 'no worktree');
        }
        const optimisticChatId =
          typeof payload.chatId === 'string'
            ? toCloudChatLocalId(payload.chatId)
            : null;
        const workspaceExternalId = workspaceExternalIdFor(workspaceLocalId);
        if (!workspaceExternalId) {
          return commandError(commandId, 'no cloud project');
        }
        const tabWorkspaceLocalId = cloudWorkspaceLocalId(workspaceExternalId);
        const tabRefusal = executionRefusal(tabWorkspaceLocalId);
        if (tabRefusal !== null) return tabRefusal;
        const repositoryRow = isRepositoryProject(tabWorkspaceLocalId);
        const rowOwnerChatId =
          shellStateRef.current === null
            ? undefined
            : cloudWorktreeOwnerChatId(shellStateRef.current, worktreeLocalId);
        const tabBinding = repositoryRow
          ? {
              worktreeId: cloudExternalIdOf(worktreeLocalId),
              ...(rowOwnerChatId === undefined
                ? {}
                : { taskChatExternalId: rowOwnerChatId }),
            }
          : { taskChatExternalId: cloudExternalIdOf(worktreeLocalId) };
        const create = trackChatCreate({
          workspaceLocalId: tabWorkspaceLocalId,
          worktreeLocalId,
        });
        try {
          let body: { chat: unknown };
          try {
            body = await createChat(
              webCoreUnlessRefused(webCoreRef.current),
              workspaceExternalId,
              {
                ...tabBinding,
                ...(optimisticChatId === null
                  ? {}
                  : { externalId: cloudExternalIdOf(optimisticChatId) }),
                ...modelBody(workspaceExternalId),
              },
              WEB_CLIENT_SURFACE_HEADERS,
            );
          } catch (error) {
            if (isInsufficientCreditsRefusal(error)) {
              setSendError(null);
              showCreditRecovery(
                typeof payload.creditRecoveryChatId === 'string'
                  ? toCloudChatLocalId(payload.creditRecoveryChatId)
                  : rowOwnerChatId !== undefined
                    ? cloudChatLocalId(rowOwnerChatId)
                    : (optimisticChatId ??
                      cloudChatLocalId(cloudExternalIdOf(worktreeLocalId))),
                'chat',
                'create',
                undefined,
                commandId,
                error,
              );
              return commandError(commandId, INSUFFICIENT_CREDITS_MESSAGE);
            }
            if (isConversationV2Unavailable(error)) {
              setSendError(error.message);
              return commandError(commandId, error.message);
            }
            throw error;
          }
          if (creditRecoveryChatIdRef.current !== null) {
            dismissCreditRecovery();
          }
          const placement = await settleCreatedChat(
            workspaceExternalId,
            body.chat,
            create,
          );
          if (repositoryRow && placement !== 'archived')
            await publishFileRoots(tabWorkspaceLocalId, worktreeLocalId);
          recordCompletedCommand(commandId);
          return { commandId, queuedWhileReconnecting: false };
        } finally {
          create.release();
        }
      }

      if (request.type === 'portal.file.directory') {
        const rootLocalId =
          typeof payload.fileRootLocalId === 'string'
            ? payload.fileRootLocalId
            : typeof request.target?.fileRootLocalId === 'string'
              ? request.target.fileRootLocalId
              : null;
        const relativeDir =
          typeof payload.relativeDir === 'string' ? payload.relativeDir : '';
        const wake = payload.wake === true;
        if (workspaceLocalId && worktreeLocalId && rootLocalId) {
          const result = await loadFileDirectory(
            workspaceLocalId,
            worktreeLocalId,
            rootLocalId,
            relativeDir,
            wake,
          );
          recordCompletedCommand(commandId);
          return {
            commandId,
            queuedWhileReconnecting: false,
            ...result,
          };
        }
        recordCompletedCommand(commandId);
        return { commandId, queuedWhileReconnecting: false };
      }

      if (request.type === 'portal.state.request') {
        const scope = typeof payload.scope === 'string' ? payload.scope : '';
        if (scope === 'overview') {
          if (reconciledOverviewRef.current !== null) {
            disarmReconciledOverview();
          } else {
            requestReload();
          }
        } else if (scope === 'files' && workspaceLocalId && worktreeLocalId) {
          await publishFileRoots(workspaceLocalId, worktreeLocalId);
        } else if (
          scope === 'worktree' &&
          workspaceLocalId &&
          worktreeLocalId
        ) {
          await publishFileRoots(workspaceLocalId, worktreeLocalId, true);
        } else if (scope === 'diff' && worktreeLocalId) {
          await refreshWorktreeChanges(
            worktreeLocalId,
            typeof payload.chatLocalId === 'string'
              ? payload.chatLocalId
              : undefined,
          );
        }
        recordCompletedCommand(commandId);
        return { commandId, queuedWhileReconnecting: false };
      }

      if (
        request.type === 'portal.chat.set_model' &&
        payload.selectionMode === 'auto'
      ) {
        if (!chatId) return commandError(commandId, 'invalid chat');
        if (payload.model !== undefined) {
          return commandError(commandId, 'invalid model');
        }
        return chainChatOperation(chatId, async () => {
          await awaitRebuild();
          const refused = (error: unknown): never => {
            const recovery = modelLibraryRecoveryOf(error);
            if (recovery !== null) {
              onModelLibraryRefusalRef.current?.({ recovery, chatId });
            }
            throw error;
          };
          const connection = webCoreRef.current;
          const target = webCoreChatTarget(shellStateRef.current, chatId);
          let mode: 'auto' | 'manual' = 'auto';
          if (connection !== null && target !== null) {
            await setChatAutoModelOverWebCore(connection, target).catch(
              refused,
            );
          } else {
            const result = await fetchJson<{ chat: unknown }>(
              `/cloud/chats/${encodeURIComponent(cloudExternalIdOf(chatId))}`,
              {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ modelSelectionMode: 'AUTO' }),
              },
            ).catch(refused);
            const updated = readChatSummary(result.chat);
            if (updated === null) {
              throw new Error('cloud chat model response is invalid');
            }
            mode = updated.modelSelectionMode === 'auto' ? 'auto' : 'manual';
          }
          patchShellState((state) =>
            patchShellStateWithChatModelSelectionMode(state, chatId, mode),
          );
          recordCompletedCommand(commandId);
          return { commandId, queuedWhileReconnecting: false };
        });
      }

      if (request.type === 'portal.chat.set_model') {
        const model = typeof payload.model === 'string' ? payload.model : null;
        if (!chatId || !model) return commandError(commandId, 'invalid model');
        return chainChatOperation(chatId, async () => {
          await awaitRebuild();
          const executionHarness = shellStateRef.current?.chatSummaries.find(
            (summary) => summary.chatId === chatId,
          )?.executionHarness;
          const selectedHarness =
            modelHarnessesRef.current[model] ??
            modelCatalogRef.current.find((option) => option.id === model)
              ?.harness;
          if (
            executionHarness !== undefined &&
            selectedHarness !== undefined &&
            selectedHarness !== executionHarness
          ) {
            return commandError(commandId, CROSS_HARNESS_MODEL_ERROR);
          }
          modelByChatRef.current.set(chatId, model);
          try {
            const connection = webCoreUnlessRefused(webCoreRef.current);
            const target = webCoreChatTarget(shellStateRef.current, chatId);
            const updated: CloudChatModelAnswer | null =
              connection !== null && target !== null
                ? await setChatModelOverWebCore(
                    connection,
                    target,
                    model,
                    selectedHarness ?? executionHarness,
                  )
                : readChatSummary(
                    (
                      await fetchJson<{ chat: unknown }>(
                        `/cloud/chats/${encodeURIComponent(
                          cloudExternalIdOf(chatId),
                        )}`,
                        {
                          method: 'PATCH',
                          headers: { 'Content-Type': 'application/json' },
                          body: JSON.stringify({ modelDefinitionId: model }),
                        },
                      )
                    ).chat,
                  );
            if (updated === null) {
              throw new Error('cloud chat model response is invalid');
            }
            const heldCatalog = modelCatalogDataRef.current;
            if (
              heldCatalog !== null &&
              updated.modelDefinitionId !== null &&
              isCatalogForScope(heldCatalog, catalogScopeRef.current)
            ) {
              const adopted = adoptGatewayDefinitionId(
                heldCatalog,
                model,
                updated.modelDefinitionId,
              );
              if (adopted !== heldCatalog) {
                modelCatalogDataRef.current = adopted;
                setModelCatalogData(adopted);
                projectModelCatalog(adopted);
              }
            }
            const revision = modelMutationRevisionRef.current + 1;
            modelMutationRevisionRef.current = revision;
            confirmedModelMutationsRef.current.set(chatId, {
              revision,
              modelDefinitionId: updated.modelDefinitionId,
              thinkingLevel: updated.thinkingLevel,
            });
            patchShellState((state) =>
              patchShellStateWithChatModel(
                state,
                chatId,
                updated.modelDefinitionId,
                updated.thinkingLevel,
              ),
            );
            if (updated.modelDefinitionId === null) {
              modelByChatRef.current.delete(chatId);
            } else {
              modelByChatRef.current.set(chatId, updated.modelDefinitionId);
            }
            const selected = modelCatalog.find(
              (option) => option.id === updated.modelDefinitionId,
            );
            if (selected?.supportedThinkingLevels?.length === 0) {
              thinkingByChatRef.current.set(chatId, null);
            }
            if (updated.fastMode !== undefined) {
              fastModeByChatRef.current.set(chatId, updated.fastMode);
              patchShellState((state) =>
                patchShellStateWithChatFastMode(
                  state,
                  chatId,
                  updated.fastMode ?? false,
                ),
              );
            }
            recordCompletedCommand(commandId);
            return { commandId, queuedWhileReconnecting: false };
          } catch (error) {
            const projected = shellStateRef.current?.chatSummaries.find(
              (summary) => summary.chatId === chatId,
            )?.model;
            if (projected === undefined) {
              modelByChatRef.current.delete(chatId);
            } else {
              modelByChatRef.current.set(chatId, projected);
            }
            const recovery = modelLibraryRecoveryOf(error);
            if (recovery !== null) {
              onModelLibraryRefusalRef.current?.({
                recovery,
                chatId,
                modelId: model,
              });
            }
            throw error;
          }
        });
      }

      if (request.type === 'portal.chat.set_thinking_level') {
        const setting = payload.thinkingLevel;
        if (!chatId || !isThinkingSetting(setting)) {
          return commandError(commandId, 'invalid thinking level');
        }
        thinkingByChatRef.current.set(chatId, encodeThinkingSetting(setting));
        thinkingMutationRevisionByChatRef.current.set(
          chatId,
          (thinkingMutationRevisionByChatRef.current.get(chatId) ?? 0) + 1,
        );
        recordCompletedCommand(commandId);
        return { commandId, queuedWhileReconnecting: false };
      }

      if (request.type === 'portal.chat.set_fast_mode') {
        const fastMode = payload.fastMode;
        if (!chatId || typeof fastMode !== 'boolean') {
          return commandError(commandId, 'invalid fast mode');
        }
        const selectedModelId =
          modelByChatRef.current.get(chatId) ??
          shellStateRef.current?.chatSummaries.find(
            (summary) => summary.chatId === chatId,
          )?.model;
        const supportsFastMode = modelCatalogRef.current.some(
          (option) =>
            option.id === selectedModelId && option.supportsFastMode === true,
        );
        if (fastMode && !supportsFastMode) {
          return commandError(
            commandId,
            'Fast mode is unavailable for this model.',
          );
        }
        fastModeByChatRef.current.set(chatId, fastMode);
        fastModeMutationRevisionByChatRef.current.set(
          chatId,
          (fastModeMutationRevisionByChatRef.current.get(chatId) ?? 0) + 1,
        );
        patchShellState((state) =>
          patchShellStateWithChatFastMode(state, chatId, fastMode),
        );
        recordCompletedCommand(commandId);
        return { commandId, queuedWhileReconnecting: false };
      }

      if (request.type === 'portal.chat.set_plugin_selections') {
        if (!chatId) return commandError(commandId, 'no chat');
        const selections = isRecord(payload.selections)
          ? payload.selections
          : null;
        if (selections === null) {
          return commandError(commandId, 'no selections');
        }
        const basedOn =
          typeof payload.basedOnDefaultsRevision === 'string'
            ? payload.basedOnDefaultsRevision
            : undefined;
        let result: CloudCapabilitiesResponse | null;
        try {
          result = await chainCapabilitySave(chatId, () =>
            saveChatCapabilities(
              webCoreRef.current,
              shellStateRef.current,
              chatId,
              selections,
              {},
              basedOn,
            ),
          );
        } catch (error) {
          if (error instanceof CloudRequestError && error.status === 400) {
            return commandError(commandId, 'invalid capability selections');
          }
          if (
            error instanceof CloudRequestError &&
            error.code === WORKSPACE_DEFAULTS_CHANGED_CODE
          ) {
            requestReload();
            return {
              ...commandError(commandId, error.message),
              errorCode: WORKSPACE_DEFAULTS_CHANGED_CODE,
            };
          }
          throw error;
        }
        if (result !== null) adoptCapabilitySaveResponse(chatId, result);
        recordCompletedCommand(commandId);
        return { commandId, queuedWhileReconnecting: false };
      }

      if (
        request.type === 'portal.script.run' ||
        request.type === 'portal.script.cancel'
      ) {
        if (
          client === null ||
          workspaceLocalId === null ||
          worktreeLocalId === null
        ) {
          return commandError(commandId, 'cloud: setup is not available');
        }
        try {
          if (request.type === 'portal.script.run') {
            if (
              (payload.target !== 'project' &&
                payload.target !== 'workspace-repo') ||
              payload.scriptName !== 'setup' ||
              (payload.target === 'workspace-repo' &&
                typeof payload.repoId !== 'string')
            ) {
              return commandError(
                commandId,
                'cloud: only frozen worktree setup can run',
              );
            }
            await client.command('script.run', {
              target: payload.target,
              ...(typeof payload.repoId === 'string'
                ? { repoId: payload.repoId }
                : {}),
              scriptName: 'setup',
              projectId: workspaceLocalId,
              worktreeId: worktreeLocalId,
            });
          } else {
            if (typeof payload.scriptKey !== 'string')
              return commandError(commandId, 'cloud: setup cannot be stopped');
            await client.command('script.cancel', {
              projectId: workspaceLocalId,
              worktreeId: worktreeLocalId,
              scriptKey: payload.scriptKey,
            });
          }
        } catch (error) {
          return commandError(
            commandId,
            error instanceof Error ? error.message : 'Setup could not be run',
          );
        }
        recordCompletedCommand(commandId);
        return { commandId, queuedWhileReconnecting: false };
      }

      if (request.type === 'portal.worktree.update') {
        if (!worktreeLocalId) return commandError(commandId, 'no cloud task');
        const rowWorkspaceLocalId =
          workspaceLocalId ??
          shellStateRef.current?.worktrees.find(
            (worktree) => worktree.localId === worktreeLocalId,
          )?.workspaceLocalId ??
          null;
        if (
          rowWorkspaceLocalId !== null &&
          isRepositoryProject(rowWorkspaceLocalId)
        ) {
          const label =
            'label' in payload
              ? typeof payload.label === 'string' &&
                payload.label.trim().length > 0
                ? payload.label.trim()
                : null
              : undefined;
          const edit = {
            ...(label === undefined ? {} : { label }),
            ...(typeof payload.hidden === 'boolean'
              ? { hidden: payload.hidden }
              : {}),
            ...(typeof payload.trackedBaseBranch === 'string'
              ? {
                  baseBranch: payload.trackedBaseBranch,
                  ...(shellStateRef.current !== null &&
                  isCloudMultiRepoWorktree(
                    shellStateRef.current,
                    worktreeLocalId,
                  )
                    ? {
                        repoId:
                          worktreeLifecycleRef.current?.readWorktree(
                            worktreeLocalId,
                          )?.repositories[0]?.externalId ??
                          WORKSPACE_ROOT_REPO_ID,
                      }
                    : {}),
                }
              : {}),
          };
          if (Object.keys(edit).length === 0) {
            recordCompletedCommand(commandId);
            return { commandId, queuedWhileReconnecting: false };
          }
          const connection = webCoreUnlessRefused(webCoreRef.current);
          const answer: { worktree?: unknown } =
            connection === null
              ? await fetchJson<{ worktree?: unknown }>(
                  `/cloud/worktrees/${encodeURIComponent(
                    cloudExternalIdOf(worktreeLocalId),
                  )}`,
                  {
                    method: 'PATCH',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(edit),
                  },
                )
              : await updateWorktreeOverWebCore(
                  connection,
                  cloudExternalIdOf(worktreeLocalId),
                  edit,
                );
          const updated = readWorktreeSummary(answer.worktree);
          if (updated === null || !patchWorktreeRow(updated)) {
            requestReload();
          } else {
            armReconciledOverview();
          }
          if (edit.baseBranch !== undefined) {
            await refreshWorktreeChanges(worktreeLocalId);
          }
          recordCompletedCommand(commandId);
          return { commandId, queuedWhileReconnecting: false };
        }
        if (payload.hidden !== undefined) {
          return commandError(commandId, CLOUD_HIDE_UNSUPPORTED);
        }
        if (payload.trackedBaseBranch !== undefined) {
          return commandError(commandId, CLOUD_BASE_BRANCH_UNSUPPORTED);
        }
        if (!('label' in payload)) {
          recordCompletedCommand(commandId);
          return { commandId, queuedWhileReconnecting: false };
        }
        const label =
          typeof payload.label === 'string' ? payload.label.trim() : '';
        const title = label.length === 0 ? null : label;
        const taskChatExternalId = cloudExternalIdOf(worktreeLocalId);
        const connection = webCoreUnlessRefused(webCoreRef.current);
        const target = webCoreChatTarget(
          shellStateRef.current,
          cloudChatLocalId(taskChatExternalId),
        );
        if (connection !== null && target !== null)
          await renameChatOverWebCore(connection, target, title);
        else
          await fetchJson<{ chat: unknown }>(
            `/cloud/chats/${encodeURIComponent(taskChatExternalId)}`,
            {
              method: 'PATCH',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ title }),
            },
          );
        cancelTitleRefresh(cloudChatLocalId(taskChatExternalId));
        if (title === null)
          unnamedChatsRef.current.add(cloudChatLocalId(taskChatExternalId));
        else
          unnamedChatsRef.current.delete(cloudChatLocalId(taskChatExternalId));
        patchShellState((state) =>
          patchShellStateWithChatTitle(
            state,
            cloudChatLocalId(taskChatExternalId),
            title,
            modelCatalog,
          ),
        );
        recordCompletedCommand(commandId);
        return { commandId, queuedWhileReconnecting: false };
      }

      if (request.type === 'portal.worktree.archive') {
        if (!worktreeLocalId) return commandError(commandId, 'no cloud task');
        const repositoryWorktree =
          shellStateRef.current !== null &&
          isCloudRepositoryWorktree(shellStateRef.current, worktreeLocalId);
        try {
          await archiveCloudWorktree(
            worktreeLocalId,
            payload.mode === 'delete' ? 'delete' : 'archive',
          );
        } catch (error) {
          const message = !repositoryWorktree
            ? CLOUD_ARCHIVE_FAILED
            : error instanceof Error
              ? error.message
              : CLOUD_WORKTREE_ACTION_FAILED_MESSAGE;
          if (!(error instanceof CloudWorktreeArchivePausedError))
            setSendError(message);
          return commandError(commandId, message);
        }
        armReconciledOverview();
        recordCompletedCommand(commandId);
        return { commandId, queuedWhileReconnecting: false };
      }

      if (request.type === 'portal.worktree.reorder') {
        return commandError(commandId, CLOUD_REORDER_UNSUPPORTED);
      }

      if (request.type === 'portal.workspace.reorder') {
        const activeWorkspaceId =
          typeof payload.activeWorkspaceId === 'string'
            ? payload.activeWorkspaceId
            : null;
        const overWorkspaceId =
          typeof payload.overWorkspaceId === 'string'
            ? payload.overWorkspaceId
            : null;
        if (!activeWorkspaceId || !overWorkspaceId) {
          return commandError(
            commandId,
            'Cloud projects could not be reordered because a project ID is missing.',
          );
        }
        try {
          await reorderCloudWorkspace(activeWorkspaceId, overWorkspaceId);
        } catch (error) {
          return commandError(
            commandId,
            error instanceof Error
              ? error.message
              : 'Cloud projects could not be reordered.',
          );
        }
        recordCompletedCommand(commandId);
        return { commandId, queuedWhileReconnecting: false };
      }

      if (request.type === 'portal.chat.cancel') {
        if (!chatId) return commandError(commandId, 'no chat');
        if (payload.withdrawFirstMessage === true) {
          const inFlight =
            worktreeLocalId === null
              ? undefined
              : worktreeCreatesInFlightRef.current.get(worktreeLocalId);
          let createAnswered = inFlight === undefined;
          void inFlight?.then(() => {
            createAnswered = true;
          });
          const connection = webCoreUnlessRefused(webCoreRef.current);
          const withdraw = async (): Promise<unknown> => {
            for (;;) {
              try {
                if (connection !== null)
                  return await withdrawFirstMessageOverWebCore(
                    connection,
                    cloudExternalIdOf(chatId),
                    payload.firstMessageWithdrawalMode === 'dismiss'
                      ? 'dismiss'
                      : 'stop',
                    worktreeLocalId === null
                      ? null
                      : cloudExternalIdOf(worktreeLocalId),
                  );
                return await fetchJson<unknown>(
                  `/cloud/chats/${encodeURIComponent(
                    cloudExternalIdOf(chatId),
                  )}/cancel`,
                  {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                      withdrawFirstMessage: true,
                      ...(payload.firstMessageWithdrawalMode === 'dismiss'
                        ? { firstMessageWithdrawalMode: 'dismiss' }
                        : {}),
                    }),
                  },
                );
              } catch (error) {
                if (
                  createAnswered ||
                  !(error instanceof CloudRequestError) ||
                  error.status !== 404
                ) {
                  throw error;
                }
                await Promise.race([
                  inFlight,
                  new Promise<void>((resolve) =>
                    setTimeout(resolve, FIRST_MESSAGE_WITHDRAW_RETRY_MS),
                  ),
                ]);
              }
            }
          };
          try {
            const body = await withdraw();
            const withdrawn = readFirstMessageWithdrawal(body);
            if (withdrawn?.worktree != null) {
              patchWorktreeRow(withdrawn.worktree);
            }
            recordCompletedCommand(commandId);
            return {
              commandId,
              queuedWhileReconnecting: false,
              ...(withdrawn === null
                ? {}
                : { result: { text: withdrawn.text } }),
            };
          } catch {
            setSendError(CLOUD_CANCEL_FAILED);
            return commandError(commandId, CLOUD_CANCEL_FAILED);
          }
        }
        const showCards = cloudInteractionStore.hideForStop(chatId);
        const threadStop = stopWebCoreCloudChatThread(chatId);
        const stop =
          async (): Promise<SubmitBrowserRemoteControlCommandResponse> => {
            const outcome = threadStop === null ? 'fallback' : await threadStop;
            if (outcome !== 'fallback') {
              if (outcome === 'stopped') {
                recordCompletedCommand(commandId);
                return { commandId, queuedWhileReconnecting: false };
              }
              const message =
                outcome === 'stale' ? CLOUD_STOP_STALE : CLOUD_CANCEL_FAILED;
              setSendError(message);
              return commandError(commandId, message);
            }
            let bound: BoundConversation | undefined;
            if (accountKey !== undefined && authGeneration !== undefined) {
              try {
                bound = await awaitConversationBinding(chatId);
              } catch (error) {
                const message =
                  error instanceof Error
                    ? error.message
                    : 'The conversation is unavailable.';
                setSendError(message);
                return commandError(commandId, message);
              }
            }
            if (bound?.view.binding?.protocolVersion === 2) {
              try {
                const result = await bound.interrupt();
                if (result.kind !== 'requested') {
                  const message =
                    result.kind === 'stale'
                      ? CLOUD_STOP_STALE
                      : 'The active execution is still loading. Try again.';
                  setSendError(message);
                  return commandError(commandId, message);
                }
              } catch {
                setSendError(CLOUD_CANCEL_FAILED);
                return commandError(commandId, CLOUD_CANCEL_FAILED);
              }
              recordCompletedCommand(commandId);
              return { commandId, queuedWhileReconnecting: false };
            }
            const message =
              bound?.view.binding?.protocolVersion === 1
                ? `${OLDER_FORMAT_CHAT_NOTICE_COPY.title}.`
                : CLOUD_CANCEL_FAILED;
            setSendError(message);
            return commandError(commandId, message);
          };
        const stopped = await stop();
        if (stopped.error !== undefined) showCards();
        return stopped;
      }

      return commandError(commandId, `cloud: ${request.type} is not supported`);
    },
    [
      client,
      dropUnansweredWorktreeRow,
      echoSentFirstMessage,
      readCloudWorktreeCreation,
      reportHeldFirstMessageRefusal,
      recordCompletedCommand,
      loadFileDirectory,
      publishFileRoots,
      refreshWorktreeChanges,
      chatIdForWorktree,
      workspaceExternalIdFor,
      settleCreatedChat,
      settleFirstSendChat,
      applyCloudGroups,
      trackChatCreate,
      patchShellState,
      modelCatalog,
      projectModelCatalog,
      awaitRebuild,
      chainCapabilitySave,
      chainChatOperation,
      adoptCapabilitySaveResponse,
      archiveCloudWorktree,
      archiveOptimistically,
      awaitChatForks,
      armReconciledOverview,
      disarmReconciledOverview,
      cancelTitleRefresh,
      requestReload,
      projectCreatedWorkspace,
      runRepositoryCreate,
      reorderCloudWorkspace,
      followUpQueue,
      showCreditRecovery,
      dismissCreditRecovery,
      accountKey,
      authGeneration,
      awaitConversationBinding,
      resolveSendChatId,
      cloudGitEnabled,
      worktreeCreationAvailable,
      patchWorktreeRow,
      followWorktreeCreation,
      armWorktreeUpgrade,
      refreshCloudGroups,
    ],
  );

  useEffect(() => {
    sendCommandRef.current = sendCommand;
    const pendingDrains = [...pendingQueueDrainsRef.current];
    pendingQueueDrainsRef.current.clear();
    for (const chatId of pendingDrains) {
      queueMicrotask(() => {
        if (!unmountedRef.current) void runQueueDrain(chatId);
      });
    }
    return () => {
      if (sendCommandRef.current === sendCommand) {
        sendCommandRef.current = null;
      }
    };
  }, [runQueueDrain, sendCommand]);

  const reload = useCallback((): void => {
    setBootstrapError(null);
    requestReload();
  }, [requestReload]);
  const [webCoreRead, setWebCoreRead] = useState({
    generation: 0,
    outage: false,
  });
  const webCoreReadRef = useRef<{
    readonly generation: number;
    timer: ReturnType<typeof setTimeout> | null;
  } | null>(null);
  const endWebCoreRead = useCallback((): void => {
    const timer = webCoreReadRef.current?.timer;
    if (timer) clearTimeout(timer);
    webCoreReadRef.current = null;
  }, []);
  const readWebCoreListing = useCallback(
    function read(generation: number, attempt: number): void {
      listingWaitersRef.current.push({
        revision: requestReload(true),
        settle: (listed) => {
          const pending = webCoreReadRef.current;
          if (pending?.generation !== generation) return;
          if (listed) {
            webCoreReadRef.current = null;
            setWebCoreRead({ generation, outage: false });
            return;
          }
          pending.timer = setTimeout(
            () => {
              if (webCoreReadRef.current === pending)
                read(generation, attempt + 1);
            },
            Math.min(2_000 * 2 ** attempt, 30_000),
          );
        },
      });
    },
    [requestReload],
  );
  useEffect(() => endWebCoreRead, [endWebCoreRead]);
  const webCoreSeenRef = useRef({
    connection: webCore,
    generation: 0,
    offline: false,
  });
  const webCoreGeneration = webCoreSnapshot?.generation ?? 0;
  useEffect(() => {
    const seen = webCoreSeenRef.current;
    if (seen.connection !== webCore) {
      webCoreSeenRef.current = {
        connection: webCore,
        generation: 0,
        offline: false,
      };
      endWebCoreRead();
      setWebCoreRead({ generation: 0, outage: false });
    }
    const current = webCoreSeenRef.current;
    if (webCoreOffline) {
      current.offline = true;
      // eslint-disable-next-line react-hooks/set-state-in-effect -- records the outage the socket reported
      setWebCoreRead((read) =>
        read.outage || read.generation > 0 ? read : { ...read, outage: true },
      );
    }
    if (webCoreGeneration <= current.generation) return;
    const reconnected = current.generation > 0 || current.offline;
    webCoreSeenRef.current = {
      connection: webCore,
      generation: webCoreGeneration,
      offline: false,
    };
    if (!reconnected) {
      setWebCoreRead({ generation: webCoreGeneration, outage: false });
      return;
    }
    endWebCoreRead();
    webCoreReadRef.current = { generation: webCoreGeneration, timer: null };
    readWebCoreListing(webCoreGeneration, 0);
  }, [
    webCore,
    webCoreGeneration,
    webCoreOffline,
    endWebCoreRead,
    readWebCoreListing,
  ]);
  const webCoreReading =
    webCoreGeneration > webCoreRead.generation &&
    (webCoreRead.generation > 0 || webCoreRead.outage);
  const unreadChatKey = Object.keys(bootstrap?.unreadByChat ?? {})
    .sort()
    .join(' ');
  const collapsedGroupRowKey = (shellState?.workspaces ?? [])
    .flatMap((workspace) => workspace.itemGroups ?? [])
    .filter((group) => group.collapsed)
    .flatMap((group) => group.memberIds)
    .sort()
    .join(' ');
  useEffect(() => {
    if (unreadChatKey === '' || typeof IntersectionObserver === 'undefined')
      return;
    const unread = new Set(unreadChatKey.split(' ').map(cloudChatLocalId));
    const show = (worktreeLocalId: string): void => {
      for (const summary of shellStateRef.current?.chatSummaries ?? []) {
        if (
          summary.worktreeLocalId === worktreeLocalId &&
          unread.delete(summary.chatId)
        )
          showTranscriptRef.current(summary.chatId);
      }
    };
    for (const worktreeLocalId of collapsedGroupRowKey.split(' '))
      if (worktreeLocalId !== '') show(worktreeLocalId);
    return watchShownSidebarWorktreeRows(show);
  }, [collapsedGroupRowKey, transcriptFanOuts, unreadChatKey]);
  const ensureWorkspaceListed = useCallback(
    async (workspaceLocalId: string): Promise<boolean> => {
      const listed = (): boolean =>
        shellStateRef.current?.workspaces.some(
          (workspace) => workspace.localId === workspaceLocalId,
        ) ?? false;
      if (listed()) return true;
      const revision = requestReload();
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, REBUILD_GATE_TIMEOUT_MS);
        listingWaitersRef.current.push({
          revision,
          settle: () => {
            clearTimeout(timer);
            resolve();
          },
        });
      });
      return listed();
    },
    [requestReload],
  );
  const refreshModelLibrary = useCallback(async (): Promise<
    ModelLibraryAccess | undefined
  > => {
    if (!modelLibraryIdentity.enabled) return undefined;
    const catalogData = await fetchModelCatalog(
      catalogScopeRef.current,
      webCoreEnabledRef.current ? awaitWebCore : null,
    );
    if (
      unmountedRef.current ||
      modelLibraryIdentityRef.current !== modelLibraryIdentity ||
      !isCatalogForScope(catalogData, catalogScopeRef.current)
    ) {
      return undefined;
    }
    modelCatalogDataRef.current = catalogData;
    setModelCatalogData(catalogData);
    projectModelCatalog(catalogData);
    return catalogData.modelLibrary;
  }, [modelLibraryIdentity, projectModelCatalog, awaitWebCore]);
  const gatewayCatalogTriedRef = useRef(new Set<string>());
  const gatewayCatalogFailuresRef = useRef(new Map<string, number>());
  useEffect(() => {
    const noted = noteUntriedGatewayChatModels(
      modelCatalog,
      (shellState?.chatSummaries ?? []).map((summary) => summary.model),
      gatewayCatalogTriedRef.current,
    );
    if (noted.length === 0) return;
    void refreshModelLibrary().catch(() =>
      releaseFailedGatewayRefetch(
        noted,
        gatewayCatalogTriedRef.current,
        gatewayCatalogFailuresRef.current,
      ),
    );
  }, [modelCatalog, shellState, refreshModelLibrary]);
  const clearSendError = useCallback((): void => {
    setSendError(null);
  }, []);
  const clearModelRoutingNotice = useCallback((): void => {
    setModelRoutingNotice(null);
  }, []);
  const clearCapabilityPruneNotice = useCallback((): void => {
    setCapabilityPruneNotice(null);
  }, []);
  const snapshotMessagesAuthoritativeByChat = Object.fromEntries(
    (bootstrap?.workspaces ?? []).flatMap((workspace) =>
      workspace.chats.map(
        (chat) =>
          [
            cloudChatLocalId(chat.externalId),
            bootstrap?.degradedBootstrapByChat[chat.externalId] !== true,
          ] as const,
      ),
    ),
  );
  const sharedChatsById = useMemo(
    () =>
      Object.fromEntries(
        (bootstrapShell?.workspaces ?? []).flatMap((workspace) =>
          workspace.chats.flatMap((chat) =>
            chat.sharedFrom === undefined
              ? []
              : [
                  [
                    cloudChatLocalId(chat.externalId),
                    {
                      containerId: chat.sharedFrom.containerId,
                      owner: chat.sharedFrom.owner,
                      ...(chat.sharedFrom.workspace === undefined
                        ? {}
                        : { workspace: chat.sharedFrom.workspace }),
                      sharedSince:
                        sharedSinceByChat[cloudChatLocalId(chat.externalId)],
                      actor:
                        sharedActorByChat[cloudChatLocalId(chat.externalId)] ??
                        (chat.sharedFrom.capabilities === undefined
                          ? undefined
                          : {
                              isOwner: false,
                              capabilities: [...chat.sharedFrom.capabilities],
                            }),
                    },
                  ] as const,
                ],
          ),
        ),
      ),
    [bootstrapShell?.workspaces, sharedActorByChat, sharedSinceByChat],
  );
  const sharedWorkspaceIds = useMemo(
    () =>
      (bootstrapShell?.workspaces ?? [])
        .filter((workspace) => workspace.sharedFrom !== undefined)
        .map((workspace) => cloudWorkspaceLocalId(workspace.externalId)),
    [bootstrapShell?.workspaces],
  );
  const workspaceExecution = useMemo(() => {
    const byId = new Map<string, CloudWorkspaceExecutionSummary | null>(
      Object.entries(createdWorkspaceExecution),
    );
    for (const workspace of bootstrapShell?.workspaces ?? []) {
      byId.set(
        cloudWorkspaceLocalId(workspace.externalId),
        readCloudWorkspaceRowExecution(workspace),
      );
    }
    return byId;
  }, [bootstrapShell?.workspaces, createdWorkspaceExecution]);
  useEffect(() => {
    workspaceExecutionRef.current = workspaceExecution;
  }, [workspaceExecution]);
  const repositoryWorkspaces = useMemo(
    (): readonly CloudRepositoryWorkspaceRef[] =>
      (shellState?.workspaces ?? []).flatMap((workspace) => {
        const repository =
          workspaceExecution.get(workspace.localId)?.repository ?? null;
        if (repository === null) return [];
        const owner = workspace.owner;
        return [
          {
            localId: workspace.localId,
            ownerOrganizationId:
              owner?.type === 'cloud-organization'
                ? owner.organizationId
                : null,
            fullName: repository.fullName,
            providerRepoId: repository.providerRepoId ?? null,
            ready: repository.provisioningState === 'READY',
            composition:
              repository.composition === undefined
                ? null
                : {
                    temporary: repository.composition.temporary,
                    repositoryNames: [
                      repository.fullName,
                      ...(repository.children ?? []).map((child) => child.name),
                    ],
                  },
          },
        ];
      }),
    [shellState, workspaceExecution],
  );
  const executionUnavailableWorkspaceIds = useMemo(
    () =>
      [...workspaceExecution].flatMap(([localId, execution]) =>
        isCloudWorkspaceExecutionAvailable(execution) ? [] : [localId],
      ),
    [workspaceExecution],
  );
  const worktreeCreationUnavailableWorkspaceIds = useMemo(
    () =>
      [...workspaceExecution].flatMap(([localId, execution]) =>
        cloudWorktreeCreationRefusal(execution, {
          cloudGitEnabled,
          worktreeCreationAvailable,
        }) === null
          ? []
          : [localId],
      ),
    [cloudGitEnabled, workspaceExecution, worktreeCreationAvailable],
  );

  const captureDebugInfo = useCallback(
    (
      workspaceLocalId: string,
      worktreeLocalId: string,
      chatId?: string,
      clientInfo?: CloudChatDebugClientInfo,
    ): CloudChatDebugInfo | null => {
      const state = shellStateRef.current;
      if (!enabled || !state) return null;
      return buildCloudChatDebugInfo({
        state,
        workspaceLocalId,
        worktreeLocalId,
        chatId,
        workspaces: bootstrap?.workspaces ?? [],
        createdChats: debugCreatedChatsRef.current,
        activityByChat: debugActivityRef.current,
        activeChatIds: new Set([
          ...streamingActivity.optimisticPendingChatIds,
          ...[...streamingActivity.liveMessages.values()].map(
            (event) => event.chatId,
          ),
        ]),
        unknownChatIds: new Set(
          Object.keys(bootstrap?.degradedBootstrapByChat ?? {})
            .map(cloudChatLocalId)
            .filter(
              (chatId) =>
                debugActivityRef.current.get(chatId)?.streamSettled !== true,
            ),
        ),
        terminalStatusByChat: terminalSessionsRef.current,
        sharedChatsById,
        clientInfo,
        origin: window.location.origin,
        capturedAt: new Date().toISOString(),
      });
    },
    [enabled, bootstrap, sharedChatsById, streamingActivity],
  );

  const conversationBindingDescriptors = useMemo<
    CloudConversationBindingDescriptor[]
  >(() => {
    if (
      !enabled ||
      accountKey === undefined ||
      authGeneration === undefined ||
      shellState === null
    ) {
      return [];
    }
    const bound = new Set<string>();
    const sharedContainers = new Map(
      (bootstrapShell?.workspaces ?? []).flatMap((workspace) =>
        workspace.chats.flatMap((chat) =>
          chat.sharedFrom === undefined
            ? []
            : [
                [
                  cloudChatLocalId(chat.externalId),
                  chat.sharedFrom.containerId,
                ] as const,
              ],
        ),
      ),
    );
    const listedSessions = new Map(
      (webCoreEnabled ? (bootstrapShell?.workspaces ?? []) : []).flatMap(
        (workspace) =>
          workspace.chats.flatMap((chat) =>
            chat.protocolVersion !== undefined
              ? [
                  [
                    cloudChatLocalId(chat.externalId),
                    {
                      sessionId: chat.coreAgentSessionId,
                      protocolVersion: chat.protocolVersion,
                    },
                  ] as const,
                ]
              : [],
          ),
      ),
    );
    return shellState.chatSummaries.flatMap((summary) => {
      if (
        summary.workspaceLocalId === undefined ||
        summary.worktreeLocalId === undefined ||
        bound.has(summary.chatId) ||
        boundChatIds?.has(summary.chatId) === false
      ) {
        return [];
      }
      bound.add(summary.chatId);
      const listedSession = listedSessions.get(summary.chatId);
      return [
        {
          accountKey,
          authGeneration,
          localChatId: summary.chatId,
          externalChatId: cloudExternalIdOf(summary.chatId),
          workspaceLocalId: summary.workspaceLocalId,
          worktreeLocalId: summary.worktreeLocalId,
          sharedRecipient: sharedContainers.has(summary.chatId),
          sharedContainerId: sharedContainers.get(summary.chatId),
          ...(listedSession === undefined ? {} : { listedSession }),
        },
      ];
    });
  }, [
    accountKey,
    authGeneration,
    boundChatIds,
    bootstrapShell?.workspaces,
    enabled,
    shellState,
    webCoreEnabled,
  ]);
  const userMessageIdForV2 = useCallback(
    (clientRequestId: string): string | undefined =>
      v2UserMessageIdsRef.current.get(clientRequestId),
    [],
  );
  const isViewerAuthoredRequest = useCallback(
    (clientRequestId: string): boolean =>
      viewerAuthoredRequestIdsRef.current.has(clientRequestId),
    [],
  );
  const ignoreConversationOpenError = useCallback((): void => undefined, []);
  const continueConversationV2Session = useCallback(
    (
      chatId: string,
      sourceAgentSessionId: string,
      beforeBindingReplace: () => Promise<void>,
      offline: () => boolean,
    ): Promise<void> =>
      chainChatOperation(chatId, async () => {
        if (offline()) throw new Error(WEB_CORE_OFFLINE_SEND);
        const continued = await continueTerminalChatInOperation(
          chatId,
          false,
          undefined,
          { sourceAgentSessionId, beforeBindingReplace },
        );
        if (!continued) throw new Error(CLOUD_CHAT_CONTINUE_FAILED_MESSAGE);
      }),
    [chainChatOperation, continueTerminalChatInOperation],
  );
  const bindings =
    conversationBindingDescriptors.length === 0
      ? null
      : createElement(CloudConversationBindings, {
          bindings: conversationBindingDescriptors,
          queueRoute: webCoreQueue,
          bindFromWebCoreThreads: webCoreEnabled,
          ...(discoveryOnlyChatIds === undefined
            ? {}
            : { discoveryOnlyChatIds, onDiscoveredV2: recordDiscoveredV2 }),
          onRecheckShare: recheckSharedChat,
          client,
          userMessageIdFor: userMessageIdForV2,
          onSnapshot: onConversationSnapshot,
          onRemove: removeConversationBinding,
          onSideEffect: observeConversationSideEffect,
          onTurnAccepted: onConversationTurnAccepted,
          onContinueSession: continueConversationV2Session,
          onTranscriptReplaced: replaceConversationTranscript,
          onOpenError: ignoreConversationOpenError,
          onWebCoreTurnSettled: handleWebCoreTurnSettled,
          onWebCoreFilesChanged: handleWebCoreFilesChanged,
          onWebCoreMeter: handleWebCoreMeter,
          onWebCoreCompactionRead: handleWebCoreCompactionRead,
          onWebCoreRunning: handleWebCoreRunning,
        });

  const retentionByWorkspace = useMemo(
    () =>
      Object.fromEntries(
        (bootstrap?.workspaces ?? []).map((workspace) => [
          cloudWorkspaceLocalId(workspace.externalId),
          {
            retainedChatCount: workspace.retainedChatCount ?? 0,
            deletionRetentionDays:
              workspace.deletionRetentionDays ?? DEFAULT_ARCHIVE_RETENTION_DAYS,
          },
        ]),
      ),
    [bootstrap?.workspaces],
  );
  useEffect(() => {
    sharedRecipientChatIdsRef.current = new Set(Object.keys(sharedChatsById));
  }, [sharedChatsById]);

  return {
    subscribeChatAttention,
    purgeTerminalHistory,
    bindings,
    cloudChatSharingEnabled:
      enabled && bootstrapShell?.cloudChatSharingEnabled === true,
    sharedChatsById: enabled ? sharedChatsById : {},
    sharedWorkspaceIds: enabled ? sharedWorkspaceIds : [],
    executionUnavailableWorkspaceIds: enabled
      ? executionUnavailableWorkspaceIds
      : [],
    worktreeCreationUnavailableWorkspaceIds: enabled
      ? worktreeCreationUnavailableWorkspaceIds
      : [],
    repositoryWorkspaces: enabled ? repositoryWorkspaces : [],
    createRepositoryWorkspace,
    abandonRepositoryCreate,
    ownerSharedChatsById:
      enabled && bootstrapShell ? bootstrapShell.ownerSharedChatsById : {},
    isViewerAuthoredRequest,
    sharedChatScopes: enabled ? sharedChatScopes : {},
    v2ChatIds: enabled
      ? [
          ...new Set([
            ...Object.entries(protocolVersionByChat).flatMap(
              ([chatId, version]) => (version === 2 ? [chatId] : []),
            ),
            ...Object.keys(bootstrap?.v2ChatsByExternalId ?? {}).map(
              cloudChatLocalId,
            ),
            ...listedV2,
          ]),
        ]
      : [],
    v1ChatIds: enabled
      ? Object.entries(protocolVersionByChat).flatMap(([chatId, version]) =>
          version === 1 ? [chatId] : [],
        )
      : [],
    lostSharedChatIds: enabled ? lostSharedChatIds : [],
    lostSharedChatContainers: enabled ? lostSharedChatContainers : {},
    hasRetainedItems:
      enabled && trashEnabled && bootstrapShell?.hasRetainedItems === true,
    retainedEvidenceUnavailable:
      enabled &&
      trashEnabled &&
      bootstrapShell?.retainedEvidenceUnavailable === true,
    worktreeAttention: enabled ? worktreeLifecycleState.attention : {},
    projectArchiveBlock: enabled
      ? worktreeLifecycleState.projectArchiveBlock
      : null,
    worktreeLifecycle: worktreeLifecycleState.lifecycle,
    retryHeldFirstMessage,
    readWorktreeDto: worktreeLifecycleState.readWorktree,
    applyWorktreeDto: patchWorktreeRow,
    retentionByWorkspace,
    captureDebugInfo,
    shellState: enabled ? shellState : null,
    webCoreOffline: enabled && webCoreOffline,
    webCoreReading: enabled && webCoreReading,
    webCoreListed: webCoreRead.generation > 0,
    clientShellLoaded: enabled && clientShellLoaded,
    firstScreenShellState,
    modelCatalogOwner: enabled && catalogScopeMatches ? catalogScope : null,
    modelLibrary: enabled ? modelSource?.modelLibrary : undefined,
    modelGatewayNotice: enabled ? modelSource?.modelGatewayNotice : undefined,
    refreshModelLibrary,
    client: enabled ? client : null,
    error: enabled ? bootstrapError : null,
    sendError,
    clearSendError,
    modelRoutingNotice,
    clearModelRoutingNotice,
    capabilityPruneNotice: enabled ? capabilityPruneNotice : null,
    clearCapabilityPruneNotice,
    creditRecovery: enabled ? creditRecovery : null,
    dismissCreditRecovery,
    recheckCreditRecovery,
    releaseCreditHold,
    retargetCreditRecovery,
    reload,
    ensureWorkspaceListed,
    refreshWorktreeChanges,
    terminalChatsById: enabled ? terminalChatsById : {},
    continuingChatIds: enabled ? continuingChatIds : [],
    forkPendingChatIds: enabled ? forkPendingChatIds : [],
    transcriptPendingChatIds: enabled ? transcriptPendingChatIds : [],
    transcriptEpochByChat: enabled ? transcriptEpochByChat : {},
    snapshotMessagesAuthoritativeByChat: enabled
      ? snapshotMessagesAuthoritativeByChat
      : {},
    conversationLoadErrorByChat: enabled ? conversationLoadErrorByChat : {},
    retryConversation,
    olderPageErrorByChat: enabled ? olderPageErrorByChat : {},
    retryOlderPage,
    dismissOlderPageError,
    continueTerminalChat,
    forkTerminalChat,
    sendCommand,
  };
}
