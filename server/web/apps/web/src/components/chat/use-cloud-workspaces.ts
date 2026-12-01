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
import { createTurnEndGate } from './turn-end-gate';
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
  sharedContainerListPath,
} from '@/lib/first-screen/first-screen-paths';
import { DEFAULT_ARCHIVE_RETENTION_DAYS } from '@canopy/protocol/archive-retention';
import { OLDER_FORMAT_CHAT_NOTICE_COPY } from '@canopy/ui-shared/components';

// ---------------------------------------------------------------------------
// Cloud (agentic-core) half of the unified `/chat` tab.
//
// CODE MOTION from the POC `cowork-page.tsx`: the bootstrap fetch, the shell
// projection, the `CloudCanopyClient` lifecycle (including stream-cursor
// carryover across rebuilds), the completed-command mirroring, the sandbox
// file-root projection, and the command interception all move here unchanged
// in behavior. New in this task: real per-workspace targeting (the POC filed
// every chat under `workspaces[0]`), `portal.workspace.create`, and the
// 402 → `INSUFFICIENT_CREDITS` composer error.
//
// The hook is fully inert when `enabled` is false: no fetch is issued, no
// client is built, and every returned value is null. `/api/cloud` routes 404 while
// the `canopy-cloud-agents` flag is off, so the surface must not call it.
//
// Lifecycle (REG-2798): the bootstrap is fetched once per generation and
// projected into `baseShellState`; creates, renames and archives PATCH that
// projection in place while the client — and every stream open on it — stays
// alive. Only a genuine
// refetch (`scope:overview`, `reload()`, bootstrap-error retry) bumps the
// generation and rebuilds both.
// ---------------------------------------------------------------------------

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
  servesCloudModels,
  setChatModelOverWebCore,
  updateWorktreeOverWebCore,
  webCoreRequest,
  type CloudChatModelAnswer,
  type WebCoreChatTarget,
} from './web-core-requests';
import { webCoreChatScope } from './web-core-cloud-chat-thread';
import {
  createWorktreeOverWebCore,
  worktreeCreateFitsWebCore,
} from './web-core-worktree-create';
import { stopWebCoreCloudChatThread } from '@/lib/web-core-client/cloud-chat-threads';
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
import {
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
import { publishCloudWorkspaceFilesMutation } from '@/lib/cloud-client/cloud-workspace-files';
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
// Type-only import (erased at build) — the service module itself is
// server-only and must never enter the client bundle.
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
import type { ChatRouteSharedChat } from '@/lib/chat-route';
import { useCloudSubagentStoreAccountScope } from '@/lib/cloud-client/agent-tasks/use-cloud-subagent-data';

/** User-facing copy for a drained AI-credit wallet (HTTP 402 from the API). */
export const INSUFFICIENT_CREDITS_MESSAGE =
  "You're out of credits. Choose a provider to keep chatting with cloud agents.";
const INSUFFICIENT_CREDITS_CODE = 'INSUFFICIENT_CREDITS';

export interface CloudCreditRecoveryNotice {
  readonly organizationId?: string;
  readonly chatId: string;
  readonly surface: 'chat' | 'new-task';
  readonly origin: 'composer' | 'queue' | 'create';
  /** Queue payload preserved across a guest's full-page sign-in navigation. */
  readonly guestDraft?: GuestDraftSnapshot;
  readonly canPurchase: boolean;
  /**
   * The refusal was the own-key compute cap (CAN-7502), not an empty wallet:
   * the notice says so and offers only the purchase.
   */
  readonly ownKeyLimit?: { readonly resetsAt: string | null };
  /**
   * The last funding read says the own-key compute allowance can pay for
   * this work (Personal, available, under its cap), so a key or gateway
   * row can fund it. Unset until the read answers.
   */
  readonly ownSourcesCanFund?: boolean;
}

/**
 * A chat whose queued rows wait for AI credits (CAN-4450). `revision` orders
 * holds so a funding recheck answered after a newer refusal, a release or an
 * account switch cannot lift the newer hold.
 */
interface QueuedCreditHoldState extends QueuedCreditHold {
  readonly revision: number;
}

/**
 * The longest a chat New Task just created stays loading while the shell's
 * send of its first message is on its way; the send normally settles first.
 */
const FIRST_SEND_PENDING_MAX_MS = 20_000;

/** Own-key credit-hold release (CAN-7502). */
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

/**
 * The code both cloud Core hand-off routes return when the org model policy
 * refuses the turn's model (CAN-2314).
 */
const MODEL_POLICY_BLOCKED_CODE = 'model_policy_blocked';
const TERMINAL_CHAT_STATE_CHANGED_CODE = 'terminal_chat_state_changed';
const CLOUD_CHAT_LIVENESS_UNKNOWN_MESSAGE =
  "Couldn't confirm whether this chat is ready. Your queued message is still waiting.";
const CLOUD_CHAT_CONTINUE_FAILED_MESSAGE =
  "Couldn't continue this chat. Try again.";

/**
 * User-facing copy for an org-blocked model (HTTP 403). Distinct from the
 * generic transport failure: the member did not do anything wrong and cannot
 * fix it by retrying, so the message has to name the cause.
 */
export const MODEL_POLICY_BLOCKED_MESSAGE =
  'Your organization has blocked this model. Pick a different model to continue.';

const CLOUD_REORDER_UNSUPPORTED = 'Cloud tasks cannot be reordered yet.';
/**
 * Shown when Core refuses (or cannot reach) the cancel. Stop stays honest on a
 * paid surface: a failure is reported so the user knows the turn is still
 * running and still spending, rather than being told it stopped.
 */
const CLOUD_CANCEL_FAILED = 'The cloud agent could not be stopped.';
const CLOUD_STOP_STALE =
  'The active turn changed before it could be stopped. Try again.';
export const CLOUD_ARCHIVE_FAILED =
  "Couldn't archive the cloud session. Try again.";
/**
 * A New Task whose create answered after its project was archived (CAN-2849).
 * Reported rather than answered with a task id the projection will never
 * carry, which would leave the shell waiting out its create timeout.
 */
export const CLOUD_TASK_PROJECT_ARCHIVED =
  "Couldn't start the task. Its project was archived.";
export const CLOUD_CHAT_LEASE_CONFLICT_MESSAGE =
  'This cloud chat is active in another browser tab. Return to that tab or wait for its turn to finish.';
const CLOUD_CHAT_LEASE_TTL_MS = 15_000;
const CLOUD_CHAT_LEASE_REFRESH_MS = 5_000;
const CLOUD_CHAT_LEASE_OWNER_KEY = 'canopy.cloud-chat-lease-owner.v1';
const CLOUD_FORCE_TERMINAL_TIMEOUT_MS = 15_000;
// Outlast the server's 20s provisioning budget (`PROVISIONING_BUDGET_MS`,
// lib/cloud/cloud-worktrees.ts) plus transit, so its 202 is received, and
// keep request + confirmation read (29s) inside the shell's 30s create wait
// (`NEW_TASK_CREATE_TIMEOUT_MS`, remote-control/remote-control-shell.tsx).
const WORKTREE_CREATE_REQUEST_TIMEOUT_MS = 25_000;
const WORKTREE_CREATE_CONFIRM_TIMEOUT_MS = 4_000;
/**
 * How long a send waits for its chat's conversation to finish connecting.
 * A connection that fails, is revoked or closes rejects the send at once, so
 * this only bounds a connection that is still loading. A slow but healthy
 * server can take more than 15 s, and dropping the send then loses it.
 */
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
/**
 * Hiding is the one half of `worktree.update` cloud cannot serve. It is
 * reversible per-row UI state that the desktop persists in its own worktree
 * store; `CloudChat` has no counterpart column, and inventing one means a
 * schema change plus the datastream-publication review that comes with it.
 * Reported rather than silently accepted so the row does not appear to hide.
 */
const CLOUD_HIDE_UNSUPPORTED = 'Cloud tasks cannot be hidden yet.';

/**
 * A Cowork task's row is its task chat, so it has no base branch to track.
 * Reported rather than dropped, so the edit does not appear to land.
 */
const CLOUD_BASE_BRANCH_UNSUPPORTED = "Cloud tasks don't track a base branch.";

/**
 * Background read cadence shared by the title and worktree collectors: eight
 * reads over about 90 seconds.
 */
const BACKGROUND_READ_DELAYS_MS: readonly number[] = [
  0, 1_000, 2_000, 4_000, 8_000, 15_000, 30_000, 30_000,
];

/**
 * Advancing a pending repository worktree create (REG-3022, R42). Until a
 * server job does it, only `POST /cloud/worktrees/<id>/retry` moves a pending
 * create on (D10: reads never do), so the client asks for it: first after the
 * answer's `Retry-After` (2 s by default), then backing off exponentially to
 * a 15 s cap, for at most three minutes.
 */
const WORKTREE_CREATION_RETRY_BASE_MS = 2_000;
const WORKTREE_CREATION_RETRY_MAX_MS = 15_000;
const WORKTREE_CREATION_FOLLOW_LIMIT_MS = 180_000;
/**
 * How many conversation bindings a chat started for a message in an empty
 * worktree waits through before its send goes ahead (REG-3022). A binding
 * remounted while it is still discovering (React's development replay of
 * effects, or a replaced resource) closes the first one it was waiting on.
 */
const STARTED_CHAT_BINDING_ATTEMPTS = 3;
/** Why a wait for a conversation binding ends when its binding unmounts. */
const CONVERSATION_BINDING_CLOSED_MESSAGE = 'The conversation was closed.';
/**
 * A wait for a conversation binding that ended because the binding unmounted
 * (a remount, or the chat left the page), not because the binding failed.
 */
class ConversationBindingClosedError extends Error {
  constructor() {
    super(CONVERSATION_BINDING_CLOSED_MESSAGE);
    this.name = 'ConversationBindingClosedError';
  }
}

/** A pending repository worktree create that never produced its first chat. */
const CLOUD_WORKTREE_CREATION_STALLED_MESSAGE =
  'This worktree is taking longer than expected to set up. Try again in a moment.';

/** A pending repository worktree create failed in a way with no copy of its own. */
const CLOUD_WORKTREE_CREATION_FAILED_MESSAGE =
  "Couldn't finish setting up this worktree. Try again.";

/** The first chat of a pending worktree create will not come. */
const CLOUD_WORKTREE_FIRST_CHAT_UNAVAILABLE_MESSAGE =
  "Couldn't start a chat in this worktree. Try again.";

/**
 * Hard cap on how long a send waits for a bootstrap-driven client rebuild.
 * A wedged refetch must delay a turn, never swallow it.
 */
const REBUILD_GATE_TIMEOUT_MS = 8_000;

/**
 * Unreachable placeholder for the client's live shell-state view: the client is
 * only built once a bootstrap has been projected, in the same commit.
 */
const EMPTY_CLOUD_SHELL_STATE = emptyRemoteControlShellState('active');

/**
 * The owner whose gateway and model policy scope a model catalog (CAN-3464):
 * the selected owned workspace, or the organization that owns the selected
 * shared one. Neither means the account's own catalog.
 */
interface CloudModelCatalogScope {
  readonly workspaceId?: string;
  readonly organizationId?: string;
}

/**
 * One owner's model catalog, tagged with the scope that fetched it.
 *
 * Kept apart from the workspace rows because it is the only part of the shell
 * that depends on the selected target: moving the selection to another owner
 * refetches this alone and leaves the rows, transcripts, and client in place.
 */
interface CloudModelCatalogData {
  /** Owner target used to fetch this exact model catalog generation. */
  readonly catalogWorkspaceId?: string;
  readonly catalogOrganizationId?: string;
  readonly models: readonly CloudModelOption[];
  readonly modelHarnesses: Readonly<Record<string, AiGatewayHarness>>;
  /** The persona's default model, for picker display only (REG-2814). */
  readonly defaultModelId: string | null;
  /**
   * Whether the persona's default model is blocked by the org model policy
   * (CAN-2314), as distinct from simply not being seeded.
   *
   * This is the one case where the "display only, never pin" rule above has to
   * bend: Core runs the persona default for any turn carrying no
   * `modelDefinitionId`, so leaving the override off would run the very model
   * the org blocked. The message route refuses that turn, so without pinning an
   * allowed model the member just gets a 403 on a chat they never picked a
   * model for.
   */
  readonly defaultModelBlocked: boolean;
  readonly defaultModelFallbackId?: string;
  /**
   * This owner's model-library access, as the catalog read answered it. Held
   * with the rows it locks, so it is withdrawn with them on an owner change.
   * Absent when the route predates the field.
   */
  readonly modelLibrary?: ModelLibraryAccess;
  /** Why the owner's AI gateway models are missing (CAN-5811). */
  readonly modelGatewayNotice?: CloudModelGatewayNotice;
}

/** The catalog a bootstrap shell arrived with, without the rows around it. */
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

/**
 * Stage one of the bootstrap: everything the chat CHROME needs — the workspace
 * rows, their chat summaries, and the model catalog — and nothing that depends
 * on the per-chat transcript fan-out below.
 *
 * Split out so the shell can commit on this alone. The fan-out is one request
 * per chat, so waiting for all of them before showing anything meant a
 * returning user watched the sidebar, tab strip, composer toolbar and rail pop
 * in together, long after the server had already answered what they contain.
 */
interface BootstrapShellData extends CloudModelCatalogData {
  readonly hasRetainedItems: boolean;
  /**
   * The retained lookup did not answer, so `hasRetainedItems` means "unknown"
   * rather than "nothing retained" (REG-2963). Kept as its own field instead
   * of widening `hasRetainedItems`: the auto-provision guard and the first-run
   * takeover read that one, and falling open there would suppress a genuine
   * first run on a transient failure.
   */
  readonly retainedEvidenceUnavailable: boolean;
  readonly cloudChatSharingEnabled: boolean;
  readonly ownerSharedChatsById: Readonly<
    Record<string, OwnerSharedChatSummary>
  >;
  readonly workspaces: readonly CloudWorkspaceSummary[];
  /**
   * The owner's workspace stream position as of the listing, or null when the
   * server did not answer one.
   */
  readonly realtimeCursor: number | null;
  /** False when the server serves no workspace stream to subscribe to. */
  readonly realtimeStream: boolean;
}

/** Stage two: everything produced by the per-chat transcript fan-out. */
interface BootstrapTranscriptData {
  readonly activeTurnIdsByChat?: Readonly<Record<string, string>>;
  readonly messagesByChat: Record<string, readonly CoreMessage[]>;
  readonly v2ChatsByExternalId: Readonly<Record<string, true>>;
  /** Server-resolved runtime binding per owned chat, keyed by external id. */
  readonly executionHarnessBindingsByChat: Readonly<
    Record<string, AnsweredHarnessBinding>
  >;
  /** Durable tool events per chat (CAN-2344), keyed by chat EXTERNAL id. */
  readonly toolActivityByChat: Record<string, readonly CloudCoreToolActivity[]>;
  readonly harnessWarningsByChat: Record<
    string,
    readonly CloudChatHarnessWarning[]
  >;
  /** Durable context compactions per chat (REG-2943), keyed by external id. */
  readonly compactionsByChat: Record<string, readonly CloudChatCompaction[]>;
  /** Agent task messages per v1 chat (REG-3095), keyed by external id. */
  readonly taskMessagesByChat: Record<string, readonly CoreMessage[]>;
  readonly taskErrorsByChat: Record<string, readonly CloudAgentTaskError[]>;
  readonly terminalSessionsByChat: Readonly<Record<string, TerminalCloudChat>>;
  readonly activeStreamsByChat: Readonly<Record<string, string | undefined>>;
  readonly unknownStreamLivenessByChat: Readonly<Record<string, true>>;
  /** Chats whose individual bootstrap request failed, keyed by external id. */
  readonly degradedBootstrapByChat: Readonly<Record<string, true>>;
  /**
   * Chats a reconnect's reload held without reading (CAN-6278), keyed by
   * external id: also degraded, read when opened or shown.
   */
  readonly unreadByChat: Readonly<Record<string, true>>;
}

interface BootstrapData extends BootstrapShellData, BootstrapTranscriptData {}

/** The stage-two shape a cold load has before any transcript has landed. */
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
  activeStreamsByChat: {},
  unknownStreamLivenessByChat: {},
  degradedBootstrapByChat: {},
  unreadByChat: {},
};

/**
 * Overlay a growing stage-two snapshot onto the last complete bootstrap.
 * Every settled chat has a `messagesByChat` entry, including degraded ones, so
 * those keys are the authoritative replacement set for every transcript map.
 */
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
    if (progress.unknownStreamLivenessByChat[chatExternalId] !== true) {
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
    activeStreamsByChat: replaceSettled(
      previous.activeStreamsByChat,
      progress.activeStreamsByChat,
    ),
    unknownStreamLivenessByChat: replaceSettled(
      previous.unknownStreamLivenessByChat,
      progress.unknownStreamLivenessByChat,
    ),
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
  readonly bootstrapActiveChatIds: readonly string[];
  readonly optimisticPendingChatIds: readonly string[];
  readonly liveMessages: ReadonlyMap<string, RemoteControlChatEventPayload>;
  /** Chats whose in-flight turn is compacting context (REG-2943). */
  readonly compactingChatIds: readonly string[];
}

interface AnsweredHarnessBinding {
  readonly modelDefinitionId: string;
  readonly harness: AiGatewayHarness;
}

interface ConfirmedModelMutation {
  readonly revision: number;
  readonly modelDefinitionId: string | null;
  readonly thinkingLevel: string | null;
  /** Terminal model to restore after applying a durable override clear. */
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
      /**
       * A repository worktree row (REG-3022) a response put on screen, so a
       * bootstrap that read the listing before it cannot drop or roll it back.
       * Recorded before its first chat's `chat` mutation, so a replay places
       * the row before the chat that sits on it.
       */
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

/**
 * An optimistic archive, replayed over any bootstrap snapshot that read the
 * workspace list before the DELETE committed (CAN-2837). It is recorded when
 * the rows are patched out — BEFORE the DELETE is answered — with
 * `revision: Infinity`, which outranks every in-flight and future bootstrap:
 * while the server has not confirmed the archive, no snapshot can be
 * authoritative about the row. A successful DELETE re-stamps it with the next
 * mutation revision, after which a bootstrap requested later is authoritative
 * again and prunes it (a session restored elsewhere must be able to come back).
 * A failed DELETE drops it before the rollback refetch so the rows return.
 */
type ArchiveTombstone = ArchiveTarget & { readonly revision: number };

/** A single closed tab, an archived task with its tabs, or a workspace. */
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

/**
 * What `retireChats` took from a chat when an archive removed it, kept so a
 * failed DELETE can give it back before the rollback refetch (CAN-2837).
 */
interface RetiredChat {
  readonly chatId: string;
  /**
   * The open stream's resume-cursor entry, present only when the client held
   * a stream for the chat. The cursor itself may be `undefined` (stream open,
   * no SSE id yet) — that entry is kept too, exactly as a rebuild keeps it.
   */
  readonly stream?: { readonly cursor: string | undefined };
  /**
   * A follow-up drain was armed: parked for the next send callback, or about
   * to be decided by an in-flight terminal-status request that the retirement
   * aborted.
   */
  readonly drainArmed: boolean;
  /**
   * The background title upgrade the chat was awaiting: the title it last
   * applied (the placeholder the server may still replace), and whether its
   * collector was already reading — a turn had gone terminal — rather than
   * waiting for the terminal that starts it.
   */
  readonly titleUpgrade?: {
    readonly expectedTitle: string;
    readonly collecting: boolean;
  };
}

/**
 * Per-chat retirement bookkeeping for a send whose POST is on the wire when
 * an archive retires its chat (CAN-2837). `retireChats` can detach only the
 * streams that are OPEN; a POST already sent cannot be recalled, and its
 * continuation would otherwise open the turn, attach a stream and echo the
 * user bubble into a chat that has left the page. The send captures the
 * chat's generation before it waits and compares afterwards: unchanged means
 * no archive touched the chat meanwhile and the fast path stands. `retired`
 * says whether the chat is still out (the DELETE unanswered) or not — back,
 * because the archive was refused, or gone, because it was confirmed.
 */
interface ChatRetirement {
  readonly generation: number;
  readonly retired: boolean;
}

/**
 * Where a created chat lands: its project and, for a tab, the task it joins.
 * A create still on the wire knows only what its request named — a new task's
 * id arrives with the answer.
 */
interface ChatPlacement {
  readonly workspaceLocalId: string;
  readonly worktreeLocalId?: string;
}

/**
 * A chat create on the wire, from its POST to its adoption (CAN-2849). The
 * object is the create's identity: an archive records the ones that overlap
 * it, and only those are retired into it.
 */
interface ChatCreate {
  readonly placement: ChatPlacement;
  /** Stop tracking the create; call once its answer has been adopted. */
  readonly release: () => void;
}

/** A New Task create that failed with nothing more specific to say. */
const CLOUD_TASK_CREATE_FAILED_MESSAGE =
  'Unable to create the task. Try again.';

/** The title of a worktree New Task is creating, until the server names it. */
const UNANSWERED_WORKTREE_LABEL = 'New worktree';
/** How soon a withdrawal that beat its create's claim is sent again. */
const FIRST_MESSAGE_WITHDRAW_RETRY_MS = 250;

/**
 * The row of a repository worktree New Task is creating while its create
 * request is in flight (REG-3094): being set up, with the first message the
 * request carries. Its revision is below any server answer's, which
 * therefore always replaces it; a refusal takes it away again.
 */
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

/** The plain-text first message a New Task create carries (REG-3094). */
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

/** Whether the server still waits to post a worktree's first message. */
function holdsFirstMessage(worktree: CloudWorktreeSummaryDto): boolean {
  const status = worktree.firstMessage?.status;
  return status === 'held' || status === 'sending';
}

/**
 * The answer of a chat cancel that took a held first message back
 * (REG-3094): its text and the worktree after it; null for a normal cancel.
 */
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

/**
 * A repository worktree create still waiting for its first chat (REG-3022);
 * see `followWorktreeCreation`.
 */
interface PendingWorktreeCreation {
  /** The first chat the create claimed; unknown for a row a reload found. */
  readonly chatExternalId: string | undefined;
  /**
   * The New Task commands waiting on it, whose failure the shell reads off
   * `failedCommandErrors`: the one that started it, and any retry of the
   * same submission that found it still pending.
   */
  readonly commandIds: Set<string>;
  readonly controller: AbortController;
  /** The adopted chat's local id, or a rejection when none will come. */
  readonly chat: Promise<string>;
  readonly settle: (
    outcome: { readonly chatId: string } | { readonly error: Error },
  ) => void;
  /** Tracked for an archive of its project or row until it settles. */
  readonly create: ChatCreate;
}

/**
 * An archive the page has issued and not yet let go of (CAN-2849).
 *
 * `retireChats` retires the chats the projection held when the archive
 * started, but a create already on the wire for the same task or project
 * answers later — during the DELETE, or after it. Its chat is inside the
 * archive all the same: the server either refused the create (the claim runs
 * under the workspace lock and checks the task and project) or accepted it
 * first and swept it into the archive. So `adoptCreatedChat` retires such a
 * chat into the archive instead of projecting it, and the archive settles it
 * with the rest: a confirmed DELETE resets it, a refused one hands it back.
 * The create is answered only once that is decided (`settleCreatedChat`).
 * Only a create the archive recorded as overlapping it is retired: one started
 * after the confirmation is the server's to refuse, and if the task was
 * restored meanwhile its chat is live.
 *
 * The record stays until the DELETE is confirmed AND every create that
 * overlapped it has settled, outliving the tombstone: a bootstrap requested
 * after the confirmation prunes that, and a create answering later still has
 * to find the archive to retire its chat into.
 */
interface ActiveArchive {
  readonly target: ArchiveTarget;
  /** Every chat retired for the archive, including ones adopted late. */
  readonly retired: RetiredChat[];
  /** The DELETE was answered with success. */
  confirmed: boolean;
  /** Creates on the wire while the DELETE was that could land inside it. */
  readonly overlappingCreates: Set<ChatCreate>;
  /** How the DELETE was answered, once it was. */
  readonly outcome: Promise<'confirmed' | 'refused'>;
}

/**
 * What adopting a created chat did with it: projected it, or retired it into
 * an archive whose DELETE decides what it finally is.
 */
type ChatAdoption =
  | { readonly kind: 'adopted' }
  | {
      readonly kind: 'retired';
      readonly outcome: Promise<'confirmed' | 'refused'>;
    };

/**
 * Whether a chat created at `placement` lands inside the archive. A closed tab
 * covers nothing: a create always makes a chat of its own.
 */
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

/**
 * The digests a response reports for a chat's session, plus the database
 * version they were committed at (REG-2782). Both the capabilities PUT and the
 * messages POST answer this shape, and the version is what orders them against
 * each other: every capability-state write goes through one version-guarded
 * transition server-side, so the higher version is the later state regardless
 * of which response the network delivers first.
 */
interface CloudCapabilityState {
  readonly capabilityBundles?: {
    readonly activeBundle?: { readonly digest: string };
    readonly pendingBundle?: { readonly digest: string };
  };
  readonly capabilityBundleStateVersion?: number;
  /**
   * Selections + warnings of the bundle the digests above actually NAME, which
   * is not always the one the request produced: both endpoints answer the
   * committed row, so a concurrent capability write can leave the chat on a
   * different bundle. Absent means the server could not establish them and the
   * chat degrades to refs-only — never a licence to substitute whatever
   * details the client already held for the previous digest.
   */
  readonly capabilitySelections?: RemoteControlChatTabPluginSelections;
  /**
   * The part of `capabilitySelections` inherited from the workspace defaults
   * (REG-3015). Absent when the workspace has none or the selections name
   * another request's bundle.
   */
  readonly inheritedCapabilitySelections?: RemoteControlChatTabPluginSelections;
  readonly warnings?: string[];
  /**
   * The named bundle's records of selected capabilities it could not fully
   * carry (REG-3042), read entry by entry with `readCapabilityUnavailable`.
   */
  readonly capabilityUnavailable?: unknown;
  /**
   * What the save, or the turn's pre-send rebuild, took out of the chat
   * because it is gone for good (REG-3042). Shown once above the composer.
   */
  readonly capabilityPruned?: unknown;
}

export interface CloudModelRoutingNotice {
  readonly chatId: string;
  readonly message: string;
}

/** The capabilities PUT response (REG-2782). */
type CloudCapabilitiesResponse = CloudCapabilityState;

/** Command request shape the portal shell dispatches (legacy command bus). */
export interface CloudCommandRequest {
  readonly type: string;
  readonly target?: Record<string, string | undefined>;
  readonly payload: unknown;
}

/** A projected repository project, as {@link CloudWorkspaces} lists it. */
export interface CloudRepositoryWorkspaceRef {
  /** `cloud:ws:<externalId>`. */
  readonly localId: string;
  /** The owning organization's external id; null is Personal. */
  readonly ownerOrganizationId: string | null;
  /** `owner/name` on GitHub. */
  readonly fullName: string;
  /** GitHub's repository id; null from a server that did not send it. */
  readonly providerRepoId: string | null;
  /** Its setup is READY: it can take part in Add repository. */
  readonly ready: boolean;
  /**
   * A combined (Add repository) project: whether it is Temporary and the
   * names of its repositories in order; null for any other project.
   */
  readonly composition: {
    readonly temporary: boolean;
    readonly repositoryNames: readonly string[];
  } | null;
}

export interface CloudWorkspaces {
  /**
   * Listen for questions and approvals in the user's chats starting or
   * ending (CAN-5656), from the page's cloud stream. Returns the
   * unsubscribe. A new function whenever the stream's account or auth
   * generation changes, so a subscriber withdraws what the old one raised.
   */
  readonly subscribeChatAttention: (
    listener: (signal: CloudAttentionRealtimeSignal) => void,
  ) => () => void;
  /**
   * Erase locally stored terminal history: a whole project's, or one row's.
   * A row is addressed by a Cowork task's chat (`chat`) or by a repository
   * worktree (`worktree`, REG-3022); either way its history is per row.
   */
  readonly purgeTerminalHistory: (
    items: readonly {
      kind: 'chat' | 'workspace' | 'worktree';
      externalId: string;
    }[],
  ) => Promise<void>;
  /** Mounted per-chat protocol bindings. The host renders this once. */
  readonly bindings: ReactNode;
  /** Server-resolved kill switch for owner-side share affordances. */
  readonly cloudChatSharingEnabled: boolean;
  /** Recipient metadata keyed by projected cloud chat id. */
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
  /** Recipient-only placeholder project ids rendered outside Projects. */
  readonly sharedWorkspaceIds: readonly string[];
  /**
   * Projected cloud project ids where no work may start: rows whose execution
   * kind could not be read. New task, send, terminal and file-write refuse
   * here with `CLOUD_WORKSPACE_EXECUTION_UNAVAILABLE_MESSAGE`; a draft is
   * never sent to another project instead. A repository project is not listed
   * (REG-3022): its chats run in their own worktrees.
   */
  readonly executionUnavailableWorkspaceIds: readonly string[];
  /**
   * Projected repository project ids where New task makes no worktree
   * (REG-3022): the Cloud Git gate or the deployment's readiness is off,
   * or the project's setup is not READY. New task refuses there before any
   * request; tabs and messages in existing worktrees keep working.
   */
  readonly worktreeCreationUnavailableWorkspaceIds: readonly string[];
  /**
   * Projected repository projects with their owner and GitHub full name
   * (REG-3091), including ones created since the last listing: what "From my
   * org" checks before offering Add to Cloud again.
   */
  readonly repositoryWorkspaces: readonly CloudRepositoryWorkspaceRef[];
  /**
   * Creates a repository-backed project (REG-3021) and says what came of it.
   * The request is claimed before it is sent (account-scoped, surviving a
   * reload or the GitHub round-trip), so submitting the same input again
   * re-sends the same id; it is never retried automatically. Also reachable
   * as `portal.workspace.create` with a `repository` key.
   */
  readonly createRepositoryWorkspace: (
    payload: CloudWorkspaceCreateCommandPayload,
  ) => Promise<CloudWorkspaceCreateOutcome>;
  /** Explicit abandon: forgets the pending repository create request. */
  readonly abandonRepositoryCreate: () => void;
  /** Owner-side cloud share containers and whether each still has recipients. */
  readonly ownerSharedChatsById: Readonly<
    Record<string, OwnerSharedChatSummary>
  >;
  /** Returns whether this browser submitted the given v2 request. */
  readonly isViewerAuthoredRequest: (clientRequestId: string) => boolean;
  /** Projected chat ids whose discovery response selected conversation v2. */
  readonly v2ChatIds: readonly string[];
  /**
   * Projected chat ids discovered as conversation v1, read-only on the web
   * (CAN-7747). A chat still being discovered is in neither list.
   */
  readonly v1ChatIds: readonly string[];
  /** Shared chats whose latest v2 open/reconnect resolved to revoked access. */
  readonly lostSharedChatIds: readonly string[];
  readonly lostSharedChatContainers: Readonly<Record<string, string | null>>;
  /**
   * Repository worktrees whose chats show a notice (REG-3022 C7), by row id:
   * an archive paused on a choice or still running, a failed setup, a lost
   * environment, a rebuild running or blocked, a restored worktree still to
   * be checked. Rebuilt from the listing on a reload.
   */
  readonly worktreeAttention: Readonly<Record<string, CloudWorktreeAttention>>;
  /**
   * A project archive (or delete) the server refused while worktrees in it
   * are still live: the ones the sidebar shows, and how many more.
   */
  readonly projectArchiveBlock: CloudProjectArchiveBlock | null;
  /** What the worktree and project notices can do (REG-3022 C7). */
  readonly worktreeLifecycle: CloudWorktreeLifecycleActions;
  /**
   * The newest DTO the page holds for a repository worktree row: what Add
   * repository reads its `lifecycleRevision` and saved `activeCombine` from.
   */
  readonly readWorktreeDto: (
    worktreeLocalId: string,
  ) => CloudWorktreeSummaryDto | undefined;
  /** Puts a newer worktree answer on its row (unless a newer one is known). */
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
  /** Archived/deleted items are returning-user evidence even with no live workspaces. */
  readonly hasRetainedItems: boolean;
  /**
   * The retained lookup failed, so `hasRetainedItems === false` means unknown
   * rather than empty. Surfaces whose only job is to reach the retained list
   * should fall open on this; surfaces that decide whether the account is new
   * must not (REG-2963).
   */
  readonly retainedEvidenceUnavailable: boolean;
  /** Projected cloud shell state, or `null` while disabled / still loading. */
  readonly shellState: RemoteControlSessionShellState | null;
  /** The web core connection is offline (CAN-6093). */
  readonly webCoreOffline: boolean;
  /** Back online, but the projects have not been read again yet (CAN-6093). */
  readonly webCoreReading: boolean;
  /** A web core listing was confirmed on this page (`hidesCloudSidebarLeg`). */
  readonly webCoreListed: boolean;
  /**
   * Whether this page's own first bootstrap has committed stage one. Unlike
   * `shellState`, which a hydrated first screen already fills, this stays
   * `false` until the client's listing lands.
   */
  readonly clientShellLoaded: boolean;
  /**
   * The shell state stage one commits from a first screen's reads, with the
   * owner its model catalog was read for, or `null` when they do not carry it
   * (CAN-3751). Built as this hook builds its own from them, so a data region
   * that renders from it renders what the surface renders once the reads
   * reach it.
   */
  readonly firstScreenShellState: (
    peek: (path: string) => FirstScreenRead | undefined,
  ) => ServedShellState | null;
  /**
   * The owner whose model catalog `shellState` offers, empty or not; `null`
   * while the selected owner's catalog is still on its way.
   */
  readonly modelCatalogOwner: CloudModelCatalogOwner | null;
  /**
   * The offered catalog owner's model-library access; `undefined` while that
   * owner's catalog is on its way or when the route predates the field.
   */
  readonly modelLibrary: ModelLibraryAccess | undefined;
  /** The offered catalog owner's AI gateway notice (CAN-5811). */
  readonly modelGatewayNotice: CloudModelGatewayNotice | undefined;
  /**
   * Refetch the selected owner's catalog and answer its access. Resolves
   * `undefined` when the owner moved while the read was out, and rejects when
   * the read failed; either way the held value is left as it was.
   */
  readonly refreshModelLibrary: () => Promise<ModelLibraryAccess | undefined>;
  /** Cloud child for the composite client; `null` while disabled / loading. */
  readonly client: CloudCanopyClient | null;
  /** Bootstrap failure message (the surface cannot render without it). */
  readonly error: string | null;
  /**
   * Last non-fatal command failure worth showing next to the composer — today
   * only the 402 `INSUFFICIENT_CREDITS` case. Additive to the brief's shape:
   * a drained wallet must not blank the whole tab the way `error` does.
   */
  readonly sendError: string | null;
  readonly clearSendError: () => void;
  readonly modelRoutingNotice: CloudModelRoutingNotice | null;
  readonly clearModelRoutingNotice: () => void;
  /** What the last save or turn removed from a chat as gone (REG-3042). */
  readonly capabilityPruneNotice: CloudCapabilityPruneNotice | null;
  readonly clearCapabilityPruneNotice: () => void;
  readonly creditRecovery: CloudCreditRecoveryNotice | null;
  readonly dismissCreditRecovery: () => void;
  /** Re-read funding for the shown recovery, e.g. after the drip is turned on. */
  readonly recheckCreditRecovery: () => void;
  /**
   * Lift a chat's queued credit hold because its work no longer needs
   * credits: the chat moved onto the person's own key (CAN-7502). Its held
   * and queued rows move onto `modelId` too, since each carries the model it
   * was queued with. As with a funded hold, the held row sends on its next
   * Retry (CAN-4450).
   */
  readonly releaseCreditHold: (chatId: string, modelId: string) => void;
  readonly retargetCreditRecovery: (commandId: string, chatId: string) => void;
  /** Re-run the bootstrap (chat list, transcripts, models). */
  readonly reload: () => void;
  /**
   * Whether the projection lists a project, after one refetch when it does
   * not (REG-3091): a project another tab created is landed on only once it
   * is here.
   */
  readonly ensureWorkspaceListed: (
    workspaceLocalId: string,
  ) => Promise<boolean>;
  /**
   * Re-read a repository worktree's Changed files lists without waking its
   * sandbox (REG-3024), through `chatLocalId` when it is one of the
   * worktree's chats. REG-3025 calls it after a push.
   */
  readonly refreshWorktreeChanges: (
    worktreeLocalId: string,
    chatLocalId?: string,
  ) => Promise<void>;
  /** Terminal Core sessions keyed by projected cloud chat id. */
  readonly terminalChatsById: Readonly<Record<string, TerminalCloudChat>>;
  /**
   * Projected chat ids whose transcript has not landed yet, because the shell
   * now commits on the workspace/model stage of the bootstrap alone. Their
   * chrome renders in full; their composer renders read-only, since the same
   * fan-out carries the live-stream cursors the reattach runs off and a
   * mid-stream chat would otherwise accept a send while reading as idle.
   *
   * A first-run visitor has no chats, so this is empty and nothing is gated —
   * which is the point of publishing early.
   */
  readonly transcriptPendingChatIds: readonly string[];
  /** Bumps when a continued chat's copied transcript must replace its cache. */
  readonly transcriptEpochByChat: Readonly<Record<string, number>>;
  /** Chats whose latest transcript snapshot came from a successful bootstrap. */
  readonly snapshotMessagesAuthoritativeByChat: Readonly<
    Record<string, boolean>
  >;
  /**
   * Chats whose ended session is being replaced. Retained on the public surface
   * with no external reader on purpose: the hook feeds it to its own
   * `projectCloudWorktreeStreaming` call, and exposing it keeps the
   * continuation lifecycle (raised on entry, cleared in the `finally`)
   * assertable without reaching into hook internals. The `chat-page.tsx`
   * banner that used to read it is gone; the label now rides
   * `streamingStatus`.
   */
  readonly continuingChatIds: readonly string[];
  readonly continueTerminalChat: (chatId: string) => Promise<void>;
  readonly forkPendingChatIds: readonly string[];
  readonly forkTerminalChat: (chatId: string) => Promise<CloudForkTarget>;
  /** Handle a cloud-bound shell command. */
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

export function cloudForkFailureMessage(failure: unknown): string {
  return failure instanceof CloudRequestError &&
    failure.code === TERMINAL_CHAT_STATE_CHANGED_CODE
    ? failure.message
    : CLOUD_FORK_FAILED_MESSAGE;
}

/**
 * `url` is backend-relative (the path AFTER `/api`) so a split deployment can
 * point every cloud call at a separate backend origin — see
 * `lib/backend-api/base.ts`. `fetchBackendUrl` supplies `credentials: 'include'`.
 */
async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetchBackendUrl(url, {
    cache: 'no-store',
    ...init,
  });
  if (!response.ok) {
    // Canopy's own coded messages are actionable ("The selected workspace is
    // no longer available.") and pass through. Anything else used to read
    // "<url> failed with 403", which the New Task composer then rendered
    // verbatim: a URL, an HTTP status and an internal noun in front of a
    // first-time visitor, the FIRST thing a guest sees when a send is blocked
    // before it ever reaches Canopy. It now reads as generic copy; the status
    // and code stay on the error for diagnostics.
    throw await cloudRequestErrorFromResponse(response);
  }
  const data: T = await response.json();
  return data;
}

/** A JSON answer with the `Retry-After` it carried, as a `202` says it. */
interface JsonAnswer<T> {
  readonly body: T;
  readonly retryAfterSeconds: number | null;
}

/**
 * `fetchJson`, keeping the success's `Retry-After`: a pending repository
 * worktree create (`202`) says when to ask for it again (REG-3022).
 */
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

/**
 * How many times a create may be attempted in total (the first try plus its
 * retries) while the caller's Core tenancy is still being provisioned.
 *
 * Budgeted per CALLER, because the two have different tolerances for waiting.
 * The BACKGROUND first-workspace provision runs behind a composer that says
 * "Setting up your project" and stays usable throughout, so it can afford the
 * full budget — with `Retry-After` clamped at 30s that is up to ~60s of
 * backoff. A FOREGROUND create from the add-workspace dialog has no such story:
 * the dialog only ever sees the settled result, so a long hold is a frozen
 * modal with no progress and no cancel. It gets one retry, which still absorbs
 * the ordinary "another request is provisioning this tenancy" bounce while
 * failing fast enough to be retried by hand.
 */
const PROVISIONING_ATTEMPTS = 3;
/**
 * The background budget for a wait on a WORKSPACE sandbox bind, which is a
 * different length of wait from a tenancy provision.
 *
 * Sized against the server's own ceiling rather than guessed: the eager mint at
 * workspace creation runs `IMMEDIATE` under `CORE_SANDBOX_PROVISION_TIMEOUT_MS`
 * (15s, `core-facade.ts`), and the guest handoff races it by construction — two
 * workspace creates run, the loser adopts the existing row and returns 201
 * straight away while the WINNER is still minting, so the chat create that
 * follows meets a claim that is legitimately held and is answered 503 +
 * `Retry-After: 2`.
 *
 * Three attempts spanned about four seconds and gave up while that mint was
 * still running perfectly normally, turning a healthy race into a terminal
 * error. Ten spans ~18s at the server's fixed two-second `Retry-After`, which
 * clears the 15s ceiling with margin.
 *
 * It does NOT try to outlast `WORKSPACE_SANDBOX_CLAIM_STALE_MS` (60s): a claim
 * whose holder died is a different failure, the stale window is its own
 * recovery, and holding a composer for a minute to cover it would be worse than
 * the error.
 */
const WORKSPACE_PROVISIONING_ATTEMPTS = 10;
/**
 * The foreground budget. One retry, which still absorbs the ordinary bounce
 * while failing fast enough that the dialog can be retried by hand.
 */
const FOREGROUND_PROVISIONING_ATTEMPTS = 2;

/** Which caller is waiting, and therefore how long it can afford to. */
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
/** Backoff used when the 503 arrived without a usable `Retry-After`. */
const PROVISIONING_FALLBACK_DELAY_MS = 2000;

/**
 * The two 503s that mean "come back in a moment", not "this failed".
 *
 * `CLOUD_ACCOUNT_PROVISIONING` is the tenancy still being provisioned;
 * `CLOUD_WORKSPACE_PROVISIONING` is that workspace's sandbox still being bound.
 * `cloud-service.ts` declares the second the deliberate "workspace-level twin"
 * of the first and gives it the same `retryAfterSeconds`, so retrying one and
 * not the other was an omission rather than a decision: a task create racing
 * its own workspace's sandbox bind threw on the first attempt and became a
 * terminal error under a composer that had been saying "Starting your chat" a
 * second earlier.
 *
 * Still a closed list. Every other status — including every other 503 — throws
 * on the first attempt, so this cannot paper over a real outage.
 */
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

/**
 * `fetchJson` plus a bounded retry for `CLOUD_ACCOUNT_PROVISIONING`.
 *
 * The first-ever create for a new user is the one that provisions that user's
 * Core tenancy, and a second POST racing it is answered 503 + `Retry-After: 2`
 * rather than being served. That is a "come back in a moment", not a failure,
 * but plain `fetchJson` surfaces it as a thrown `CloudRequestError` like any
 * other — so a caller without this would show a new user a hard error on the
 * one request that matters most.
 *
 * Only that code is retried: every other status (including other 503s) throws
 * on the first attempt, so this cannot silently paper over a real outage.
 *
 * `init.signal` aborts the WAIT as well as the request. The backoff can hold
 * for the better part of a minute, which easily outlives a user who navigates
 * away mid-provision, and a bare `setTimeout` would keep the loop alive to
 * issue another POST for a screen that is gone.
 */
async function fetchJsonWhileProvisioning<T>(
  url: string,
  // Required, and named rather than numeric: the two budgets exist precisely
  // because the wrong one is a frozen modal, so the choice must not be
  // available by omission. A defaulted count would hand a future foreground
  // caller the background budget for free.
  caller: ProvisioningCaller,
  init?: RequestInit,
): Promise<T> {
  return retryWhileProvisioning(
    () => fetchJson<T>(url, init),
    caller,
    init?.signal ?? null,
  );
}

/**
 * The retry loop of `fetchJsonWhileProvisioning`, for any request: `attempt`
 * runs again, on the caller's budget, while it is refused as provisioning.
 */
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
      // A `Retry-After: 0` means "retry now" and is honored as such; the
      // fallback covers an absent or unparseable header, not a zero one.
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
      // Rethrow the 503 rather than inventing an abort error: the caller is
      // unmounted by definition, so this only has to stop the loop.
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
  /** Read off the wire, so validated before it is held. */
  modelLibrary?: unknown;
  modelGatewayNotice?: unknown;
}

/** A gateway notice off the wire; a malformed one is dropped, an off-site link too. */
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

/** What the server asked for when it refused an explicit model selection. */
export type CloudModelLibraryRecovery = 'sign_in' | 'add_credits';

export interface CloudModelLibraryRefusal {
  readonly recovery: CloudModelLibraryRecovery;
  /** The chat the selection was for; absent for a chat not created yet. */
  readonly chatId?: string;
  readonly modelId?: string;
}

const MODEL_LOCKED_CODE = 'model_locked';

/**
 * The recovery a refused model selection names, or `null` for any other
 * failure. A guest's refusal is the route's plain unauthorized answer, so it
 * is only read as one on a request that named a model.
 */
export function modelLibraryRecoveryOf(
  error: unknown,
  isGuest: boolean,
): CloudModelLibraryRecovery | null {
  if (!(error instanceof CloudRequestError)) return null;
  if (error.status === 403 && error.code === MODEL_LOCKED_CODE) {
    return 'add_credits';
  }
  return isGuest && error.status === 401 ? 'sign_in' : null;
}

/**
 * The model catalog for one owner scope, and nothing else. With
 * canopy-web-core-client on, `webCore` waits for the page's connection to be
 * online (or ended: closed, or refused for good), and a connection serving `core.catalog.snapshot.get` revision 2
 * answers the route's body over it (CAN-6093); otherwise, the route.
 */
export async function fetchModelCatalog(
  scope: CloudModelCatalogScope,
  webCore: (() => Promise<WebCoreConnection>) | null = null,
): Promise<CloudModelCatalogData> {
  const connection = webCore === null ? null : await webCore();
  // Its revisions are known only once online: a /chat load reads this while
  // the handshake is still out, and must not take the route for that. A
  // connection that will never be online again takes it, so this never hangs.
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

/**
 * The override to pin when the persona default is blocked or unavailable; a
 * genuinely unset default still leaves Core in charge (REG-2922). See
 * `policyFallbackModelRef`.
 */
function policyFallbackModelIdOf(
  catalog: CloudModelCatalogData,
): string | undefined {
  return (
    catalog.defaultModelFallbackId ??
    (catalog.defaultModelBlocked ? catalog.models[0]?.id : undefined)
  );
}

/** What the projection reads from the held catalog. */
interface HeldModelCatalogProjection {
  /**
   * Whether the held catalog was fetched for the selected owner. Another
   * owner's catalog is never offered (CAN-3464): neither a picker nor a send
   * may use it while this owner's is on its way.
   */
  readonly offered: boolean;
  /**
   * The held rows and harness map, for deriving what a chat is running from
   * its own history. Read even when not offered — a chat is never derived
   * against an empty catalog, which would drop a pending pick — and withdrawn
   * from the result before it is published.
   */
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

// Returning-user evidence is optional; a flag flip or transient retained-items
// failure must not block workspaces and models. The marker keeps "we could
// not find out" distinguishable from "nothing is retained" for consumers that
// must fall open on the former (REG-2963).
const UNKNOWN_RETAINED_EVIDENCE: RetainedEvidence = {
  workspaces: [],
  chats: [],
  unavailable: true,
};

interface CloudWorkspaceListing {
  readonly workspaces: readonly CloudWorkspaceSummary[];
  readonly cloudChatSharingEnabled?: boolean;
  /** The owner's workspace stream position as of this listing. */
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

/**
 * Whether a first-screen shared-container listing lets stage one compose
 * without further reads: a failed listing reads as empty, as it does in
 * `fetchAllSharedContainerPages`'s callers, and a listing with more pages or
 * a shared cloud chat (whose discovery is its own read) does not.
 */
function sharedListingComposesEmpty(
  read: FirstScreenRead | undefined,
): boolean {
  if (read === undefined) return false;
  const body = firstScreenBody(read);
  if (body === undefined) return true;
  if (!isRecord(body)) return false;
  if (typeof body.nextCursor === 'string') return false;
  const containers: unknown[] = Array.isArray(body.containers)
    ? body.containers
    : [];
  return !containers.some(
    (container) =>
      isRecord(container) && container.containerType === 'CLOUD_CHAT',
  );
}

/**
 * Stage one from the server-rendered first screen's reads, composed as
 * `fetchBootstrapShell` composes the browser's own, or `null` when a read it
 * needs is missing, and the browser then fetches stage one itself.
 */
/**
 * The chat (local id) the browser last had selected, if a task was. Without a
 * remembered tab it is the row's own chat, which `rowOwnerChatId` resolves:
 * by default the chat a Cowork task row is named for. A repository worktree's
 * row names the worktree rather than any chat (REG-3022), so a caller holding
 * the shell passes a resolver that finds its first tab.
 */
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

/** The pending chats other than the one the browser last had selected. */
function backgroundChatIdsOf(
  pendingChatIds: readonly string[],
  selectedChatId: string | undefined = persistedSelectedChatId(),
): ReadonlySet<string> {
  return new Set(pendingChatIds.filter((chatId) => chatId !== selectedChatId));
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
  for (const organizationId of organizationIds) {
    for (const list of ['shared-with-me', 'shared-by-me'] as const) {
      if (
        !sharedListingComposesEmpty(
          peek(sharedContainerListPath(list, organizationId)),
        )
      ) {
        return null;
      }
    }
  }
  return composeBootstrapShell(
    listing,
    retained,
    modelCatalogDataFrom(catalogScope, catalog),
    [],
    {},
  );
}

/** No catalog yet: the projection withdraws it until the real one lands. */
const NO_MODEL_CATALOG: CloudModelCatalogData = {
  models: [],
  modelHarnesses: {},
  defaultModelId: null,
  defaultModelBlocked: false,
};

/**
 * The rows of stage one from the app-wide first screen's workspace listing,
 * while the chat surface's own reads (the model catalog, retained items) are
 * still streaming in (CAN-3751). The surface then renders its projects from
 * the first paint, and New Task renders settled rather than waiting for a
 * project to target, so its composer is never replaced when they land. The
 * catalog stays withdrawn, as it is while a new owner's catalog loads.
 *
 * Only for a returning account: one with chats in projects of its own and no
 * organization. Shared projects come with the chat surface's reads, and so
 * do the retained items, which only decide first-run chrome an account with
 * chats never shows; until they land the shell reads none, as the rail does.
 */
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

/** Stage one includes retained-item evidence before choosing first-run chrome. */
export async function fetchBootstrapShell(
  trashEnabled: boolean,
  organizationIds: readonly string[],
  catalogScope: CloudModelCatalogScope,
  webCore: (() => Promise<WebCoreConnection>) | null,
): Promise<BootstrapShellData> {
  // The shared-chat listings depend on nothing above, so they run in the same
  // round as the workspace, retained, and catalog reads instead of after them.
  const sharing =
    webCore === null
      ? Promise.resolve(null)
      : webCore().then(async (connection) => {
          await webCoreOnlineOrEnded(connection);
          return sharedChatsWebCore(connection);
        });
  const [listing, retained, catalog, sharedWorkspaces, ownerSharedChatsById] =
    await Promise.all([
      // With canopy-web-core-client on, the listing comes over the web core
      // (CAN-6092, CAN-6093), or its route when the web core refused for
      // good (CAN-6859); the rest of stage one stays on its routes.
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
  // A failed list (its recipient count, say) must not hide the shares:
  // those organizations take the routes, which count each chat apart.
  const overRoutes =
    failed.length === 0 ? {} : await ownerSharedChatsOverRoutes(failed);
  return {
    ...Object.fromEntries(
      chats.flat().map((chat) => [
        cloudChatLocalId(chat.chatId),
        {
          containerId: chat.containerId,
          organizationId: chat.organizationId,
          hasRecipients: chat.recipientCount > 0,
          recipientCount: chat.recipientCount,
          recipientCountExact: true,
        },
      ]),
    ),
    ...overRoutes,
  };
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
      // Cloud-chat sharing is organization-only, so every cloud-chat
      // container carries its owning organization.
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

/** A cloud chat share the recipient listing can place under a project. */
type SharedCloudChatContainer = SharedContainerSummary & {
  cloudChatId: string;
  organizationId: string;
};

/** What the shared-chat projection reads from a share. */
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

/** A listed shared chat, with the share it lists under. */
interface SharedChat {
  readonly listing: SharedChatListing;
  readonly chat: CloudChatSummary;
}

function isSharedCloudChatContainer(
  container: SharedContainerSummary,
): container is SharedCloudChatContainer {
  return (
    // Cloud-chat sharing is organization-only, so every cloud-chat container
    // carries its owning organization.
    container.containerType === 'CLOUD_CHAT' &&
    typeof container.cloudChatId === 'string' &&
    typeof container.organizationId === 'string'
  );
}

/** One chat shared with this account, as its synthetic project lists it. */
function sharedCloudChatSummary(
  container: SharedChatListing,
  coreAgentSessionId: string,
  owner: { readonly name: string; readonly image?: string } | undefined,
): CloudChatSummary {
  return {
    externalId: container.cloudChatId,
    title: container.title,
    taskChatExternalId: null,
    modelDefinitionId: null,
    thinkingLevel: null,
    coreAgentSessionId,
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
    },
  };
}

/**
 * The synthetic project a shared chat lists under: one per owner, owner
 * project, and organization. Grouped per organization too (CAN-3458): a share
 * lists only under the organization it was shared into, so one owner
 * workspace shared into two organizations yields one project per organization.
 */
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

/**
 * The same chats from `core.sharing.chats.sharedWithMe.list`: each row has
 * its session, protocol version and owner, so nothing is looked up per chat.
 * An organization whose list fails takes the routes.
 */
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
  const listed = rows
    .flat()
    .flatMap(({ sessionId, protocolVersion, ...row }) => {
      // As over the routes: a version 1 chat, or one Core has not provisioned.
      if (protocolVersion !== 2 || sessionId === null) return [];
      const listing: SharedChatListing = {
        id: row.containerId,
        cloudChatId: row.chatId,
        organizationId: row.organizationId,
        ownerUserId: row.owner.userId,
        title: row.title,
        createdAt: row.createdAt,
        capabilities: row.capabilities,
        ...(row.workspace === undefined
          ? {}
          : { cloudWorkspace: row.workspace }),
      };
      return [
        {
          listing,
          chat: sharedCloudChatSummary(listing, sessionId, row.owner),
        },
      ];
    });
  return failed.length === 0
    ? listed
    : [...listed, ...(await sharedChatsOverRoutes(failed))];
}

/**
 * `workspaces` with the shared chat a chat link was authorized for
 * (REG-3030). Shared-chat discovery fails softly, per organization listing and
 * per chat, so the chat the server already resolved for the link is listed
 * from that answer, in the project the listing would put it in. When
 * `workspaces` already list the chat, they are returned as they are, which
 * tells the caller that discovery found it itself.
 */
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
  // Shared projects come first, as the bootstrap lists them.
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

/** Retry transient read failures without retaining work after navigation. */
async function fetchChatBootstrap(
  chatExternalId: string,
  signal: AbortSignal,
  priority?: RequestPriority,
): Promise<CloudChatBootstrap> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await fetchJson<CloudChatBootstrap>(
        `/cloud/chats/${encodeURIComponent(chatExternalId)}/messages`,
        { signal, ...(priority === undefined ? {} : { priority }) },
      );
    } catch (error) {
      const retryable =
        error instanceof CloudRequestError
          ? [408, 500, 502, 503, 504].includes(error.status)
          : error instanceof TypeError;
      if (signal.aborted || !retryable || attempt >= 2) throw error;
      await new Promise<void>((resolve, reject) => {
        const onAbort = (): void => {
          clearTimeout(timer);
          reject(error);
        };
        const timer = setTimeout(
          () => {
            signal.removeEventListener('abort', onAbort);
            resolve();
          },
          500 * 2 ** attempt,
        );
        signal.addEventListener('abort', onAbort, { once: true });
      });
    }
  }
}

/**
 * Whether the rail lists no cloud project (CAN-6093): only while the web core
 * is offline or reading the projects again before any listing was confirmed
 * on this page. After one, the rail keeps the rows it last confirmed under
 * the offline row, as it does with the web core off; calls still fail
 * `unavailable` while offline.
 */
export function hidesCloudSidebarLeg(web: {
  readonly offline: boolean;
  readonly reading: boolean;
  readonly listed: boolean;
}): boolean {
  return (web.offline || web.reading) && !web.listed;
}

/**
 * Which fan-out the next bootstrap runs (CAN-6278): lazy only when every
 * reload folded into it came from a web core reconnect. Taken when a
 * bootstrap starts, so a request after that start counts toward the next;
 * a bootstrap cancelled before its fan-out lands restores what it took.
 */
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
  // The listing names the session's protocol from the chat row (CAN-6744); a
  // summary without it (an older server), or one Core refused, is discovered
  // below. A v1 chat open when its binding mounts still discovers it, which
  // confirms the row.
  if (trustListed && chat.protocolVersion !== undefined)
    return chat.protocolVersion;
  // The chat's conversation binding discovers it too; reuse that answer while
  // the chat still names the same session rather than asking twice.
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

/**
 * Stage two: selected transcript first, then bounded background loading.
 * A failed chat contributes a degraded snapshot. Each callback receives a
 * cloned cumulative snapshot so siblings cannot mutate it after publication.
 * `lazy` (a web core reconnect, CAN-6278) loads only the selected and opened
 * chats, and holds every other one degraded and unread on its last
 * transcript until it is opened or shown.
 */
export async function fetchBootstrapTranscripts(
  shell: BootstrapShellData,
  previous: BootstrapData | null,
  signal: AbortSignal,
  onChatSettled?: (chatExternalId: string, progress: BootstrapData) => void,
  authoritativeWorkspaces: readonly CloudWorkspaceSummary[] = shell.workspaces,
  options?: {
    selectedChatId?: string;
    /** An opened chat loads at once; a shown one (`'low'`) behind it. */
    registerActivation?: (
      activate: (chatId: string, priority?: RequestPriority) => void,
    ) => void;
    lazy?: boolean;
    discoverProtocol?: boolean;
    /**
     * Account scope (`conversationDiscoveryScope`) for sharing discovery
     * answers with the chats' conversation bindings. Omitted, every chat is
     * discovered here.
     */
    discoveryScope?: string;
    /**
     * Take each chat's protocol from its summary rather than discovering it
     * (CAN-6744, with canopy-web-core-client on). Off, every chat is
     * discovered, as before.
     */
    trustListedProtocol?: boolean;
    /** Chats whose listed v2 session Core refused: discovered, not trusted. */
    refusedListedV2?: ReadonlySet<string>;
    onProtocolDiscovered?: (
      chatExternalId: string,
      protocolVersion: 1 | 2,
    ) => void;
  },
): Promise<BootstrapData> {
  const { workspaces } = shell;
  // Flat chat list for the transcript prefetch and the artifact projection;
  // the shell projection itself is workspace-shaped.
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
  const workspaceExternalIdByChat = new Map(
    workspaces.flatMap((workspace) =>
      workspace.chats.map(
        (chat) => [chat.externalId, workspace.externalId] as const,
      ),
    ),
  );
  const activeStreamsByChat: Record<string, string | undefined> = {};
  const unknownStreamLivenessByChat: Record<string, true> = {};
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
    activeStreamsByChat: { ...activeStreamsByChat },
    unknownStreamLivenessByChat: { ...unknownStreamLivenessByChat },
    degradedBootstrapByChat: { ...degradedBootstrapByChat },
    unreadByChat: { ...unreadByChat },
  });
  // Failed reads say nothing about history or liveness. Keep the last
  // loaded history only while this chat still names the same Core session.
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
    unknownStreamLivenessByChat[chat.externalId] = true;
    degradedBootstrapByChat[chat.externalId] = true;
  };
  // Background chats yield to the first screen: the selected transcript and
  // the page's own reads go first in the browser's request queue.
  const load = async (
    chat: CloudChatSummary,
    priority?: RequestPriority,
  ): Promise<void> => {
    // A held chat stays held until its reads answer: a sibling settling
    // meanwhile publishes this chat's snapshot too.
    const release = (): void => {
      delete v2ChatsByExternalId[chat.externalId];
      delete unknownStreamLivenessByChat[chat.externalId];
      delete degradedBootstrapByChat[chat.externalId];
      delete unreadByChat[chat.externalId];
    };
    try {
      const protocolVersion = options?.discoverProtocol
        ? await discoverChatProtocol(
            chat,
            signal,
            options.discoveryScope,
            priority,
            options.trustListedProtocol === true &&
              options.refusedListedV2?.has(chat.externalId) !== true,
          )
        : 1;
      // Only a discovered answer names the protocol: the undiscovered default
      // must not mark a chat read-only as v1 (CAN-7747).
      if (options?.discoverProtocol)
        options.onProtocolDiscovered?.(chat.externalId, protocolVersion);
      if (protocolVersion === 2) {
        release();
        v2ChatsByExternalId[chat.externalId] = true;
        messagesByChat[chat.externalId] = [];
        return;
      }
      const chatBootstrap = await fetchChatBootstrap(
        chat.externalId,
        signal,
        priority,
      );
      release();
      if (chatBootstrap.activeTurnId)
        activeTurnIdsByChat[chat.externalId] = chatBootstrap.activeTurnId;
      messagesByChat[chat.externalId] = chatBootstrap.messages;
      toolActivityByChat[chat.externalId] = chatBootstrap.toolActivity ?? [];
      harnessWarningsByChat[chat.externalId] =
        chatBootstrap.harnessWarnings ?? [];
      compactionsByChat[chat.externalId] = chatBootstrap.compactions ?? [];
      taskMessagesByChat[chat.externalId] = chatBootstrap.taskMessages ?? [];
      taskErrorsByChat[chat.externalId] = chatBootstrap.taskErrors ?? [];
      if (chatBootstrap.terminalSession !== undefined) {
        terminalSessionsByChat[chat.externalId] = {
          ...chatBootstrap.terminalSession,
          workspaceExternalId:
            workspaceExternalIdByChat.get(chat.externalId) ?? '',
        };
      }
      const answeredModelDefinitionId = latestAnsweredModelDefinitionId(
        chatBootstrap.messages,
      );
      if (
        chatBootstrap.executionHarness !== undefined &&
        answeredModelDefinitionId !== undefined
      ) {
        executionHarnessBindingsByChat[chat.externalId] = {
          modelDefinitionId: answeredModelDefinitionId,
          harness: chatBootstrap.executionHarness,
        };
      }
      // A discovered v1 chat is read-only and its stream is never resumed
      // (CAN-7747), so nothing would clear a live marker recorded here.
      if (options?.discoverProtocol === true) {
        // Read-only: no live-stream or unknown-liveness marker.
      } else if (chatBootstrap.activeStream !== undefined) {
        activeStreamsByChat[chat.externalId] = chatBootstrap.activeStream.after;
      } else if (chatBootstrap.livenessUnknown === true) {
        unknownStreamLivenessByChat[chat.externalId] = true;
      }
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
      // Still bound to its own conversation, which stays live (v2).
      if (previous?.v2ChatsByExternalId[chat.externalId] === true)
        v2ChatsByExternalId[chat.externalId] = true;
    }
  }
  const started = new Set<string>();
  /** Chats the user opened while queued; they load at default priority. */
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

/**
 * Wait `delayMs`, or less when `signal` aborts. Resolves `false` when aborted.
 */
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

/**
 * Where a repository worktree create stands (REG-3022), read from either of
 * the answers that carry it: the create and its retry
 * (`{ pending, worktree, chat }`) and the read-only worktree GET
 * (`{ worktree, creation: { pending, chat } }`). `null` when the answer says
 * neither; a worktree row that cannot be read is `worktree: null`, and the
 * chat stays untyped for the adoption to read.
 */
interface WorktreeCreationAnswer {
  readonly worktree: CloudWorktreeSummaryDto | null;
  readonly pending: boolean;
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
    chat: creation.chat ?? null,
  };
}

/**
 * How long a pending worktree create waits before its next retry: the
 * server's `Retry-After` when it names one, else 2 s, doubling per attempt to
 * a 15 s cap. A longer `Retry-After` is honored as given.
 */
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

/**
 * What a failed retry of a pending worktree create means (R42). Work still
 * running, a busy tenancy, an untyped server or
 * gateway failure and a dropped request are tried again. Anything typed is
 * the create's answer, reported in the fixed copy for its code (never the
 * body's text); a create that is gone or not this account's also refetches.
 */
type WorktreeCreationRetryFailure =
  | {
      readonly kind: 'transient';
      readonly retryAfterSeconds: number | null;
    }
  | {
      readonly kind: 'terminal';
      readonly message: string;
      readonly reload: boolean;
    };

function classifyWorktreeCreationRetryFailure(
  error: unknown,
): WorktreeCreationRetryFailure {
  // Offline, reset, or an answer that was not JSON: ask again.
  if (!(error instanceof CloudRequestError)) {
    return { kind: 'transient', retryAfterSeconds: null };
  }
  const transient = (): WorktreeCreationRetryFailure => ({
    kind: 'transient',
    retryAfterSeconds: error.retryAfterSeconds,
  });
  // This is a confirmed setup failure, not an ambiguous create response.
  // Another POST can mint a new sandbox and rerun the same failing commands.
  // Publish the failed row and leave that retry to the person who owns it.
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
  if ([401, 403, 404].includes(error.status)) {
    return {
      kind: 'terminal',
      message: CLOUD_WORKTREE_FIRST_CHAT_UNAVAILABLE_MESSAGE,
      reload: true,
    };
  }
  // The tenancy or the project sandbox is still being bound.
  if (
    error.code !== null &&
    RETRYABLE_PROVISIONING_CODES.includes(error.code)
  ) {
    return transient();
  }
  if (error.code === INSUFFICIENT_CREDITS_CODE) {
    return {
      kind: 'terminal',
      message: INSUFFICIENT_CREDITS_MESSAGE,
      reload: false,
    };
  }
  if (error.code === MODEL_POLICY_BLOCKED_CODE) {
    return {
      kind: 'terminal',
      message: MODEL_POLICY_BLOCKED_MESSAGE,
      reload: false,
    };
  }
  if (
    error.code === null &&
    (error.status === 408 || error.status === 429 || error.status >= 500)
  ) {
    return transient();
  }
  // Canopy's own coded refusals carry product copy; anything else reads as
  // the generic failure.
  return {
    kind: 'terminal',
    message:
      error.code === null
        ? CLOUD_WORKTREE_CREATION_FAILED_MESSAGE
        : error.message,
    reload: false,
  };
}

/** Worktree collection of one repository project, by its Core external id. */
function worktreesPathFor(workspaceExternalId: string): string {
  return `/cloud/workspaces/${encodeURIComponent(workspaceExternalId)}/worktrees`;
}

/**
 * Narrow a create response onto the summary the patch helpers project from.
 * A body that does not match is never patched: the caller falls back to a
 * refetch, so a route contract that drifts degrades to the old behavior rather
 * than to an invisible (or half-projected) new row.
 */
/** Narrow one `{version, digest}` bundle ref off a summary payload. */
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

/** Narrow the summary's capability fields (REG-2782); absent when unusable. */
function readCapabilityFields(value: Record<string, unknown>): {
  capabilityBundles?: NonNullable<CloudChatSummary['capabilityBundles']>;
  capabilitySelections?: RemoteControlChatTabPluginSelections;
  inheritedCapabilitySelections?: RemoteControlChatTabPluginSelections;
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
  // Selections are server-typed same-origin data narrowed at the container
  // level only; the projection and picker treat them as opaque refs.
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

/** Container-level narrowing of a selections snapshot off a summary payload. */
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
    // Kept so a later capability save does not drop what a Try it selected
    // before it was installed (CAN-4359).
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

/** A chat's ids on the web core, or null while it stays on REST (CAN-6092). */
function webCoreChatTarget(
  state: RemoteControlSessionShellState | null,
  chatId: string,
): WebCoreChatTarget | null {
  const scope = state === null ? null : webCoreChatScope(state, chatId);
  return scope === null
    ? null
    : { ...scope, chatId: cloudExternalIdOf(chatId) };
}

/**
 * A chat's capability save (REG-2782): over the web core while it serves the
 * chat (CAN-6092), else `PUT /cloud/chats/<id>/capabilities`. Both answer the
 * PUT's fields; null when the web core answer carries none.
 */
async function saveChatCapabilities(
  connection: WebCoreConnection | null,
  state: RemoteControlSessionShellState | null,
  chatId: string,
  pluginSelections: Record<string, unknown>,
  headers: Readonly<Record<string, string>> = {},
): Promise<CloudCapabilitiesResponse | null> {
  const target = webCoreChatTarget(state, chatId);
  const answer =
    connection === null || target === null
      ? undefined
      : await savePluginSelectionsOverWebCore(
          connection,
          target,
          pluginSelections,
        );
  // A chat on REST, or a selection too large for the web core's update.
  if (answer === undefined)
    return fetchJson<CloudCapabilitiesResponse>(
      `/cloud/chats/${encodeURIComponent(cloudExternalIdOf(chatId))}/capabilities`,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify({ pluginSelections }),
      },
    );
  if (answer === null) return null;
  // As fetchJson reads the PUT's JSON: the same fields, unnarrowed.
  const saved: CloudCapabilitiesResponse = JSON.parse(JSON.stringify(answer));
  return saved;
}

/**
 * Adopting a created chat's stream step: attaches its event stream, except
 * for a v1 chat, which is read-only on the web (CAN-7747). A same-key retry
 * of a create claimed before then can answer one.
 */
export function attachAdoptedChatStream(
  created: unknown,
  chatId: string,
  attachStream: (chatId: string) => void,
): void {
  if (isRecord(created) && created.protocolVersion === 1) return;
  attachStream(chatId);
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
    // Absent for a Cowork chat and from an older server, and left absent for
    // anything that is not an id, so a Cowork summary keeps its shape and a
    // summary overlaid on a listed chat never clobbers its id with null.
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
          },
        }
      : {}),
    ...readCapabilityFields(value),
  };
}

/** A project answer narrowed onto the summary the patch helpers project from. */
interface CloudWorkspaceSummaryRead {
  readonly workspace: CloudWorkspaceSummary;
  /**
   * A worktree row, or the whole worktree list, was unreadable and left out
   * of `workspace`. The summary is still projected, so the project is never
   * invisible, and the caller refetches to bring the missing rows in, as it
   * does for a project it cannot read at all.
   */
  readonly hasUnreadableWorktrees: boolean;
}

export function readWorkspaceSummary(
  value: unknown,
): CloudWorkspaceSummaryRead | null {
  if (!isRecord(value)) return null;
  // How the project executes (REG-3021). An older server omits the kind, which
  // is Cowork; a row whose kind cannot be read is not projected at all (the
  // caller refetches), so a repository project is never patched in as Cowork.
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
  // Only a repository project has worktrees. An absent key stays absent
  // ("not loaded"), never an empty list.
  const worktrees =
    execution.executionKind === 'REPOSITORY'
      ? readWorktreeRows(value.worktrees)
      : { rows: undefined, unreadable: false };
  const workspace: CloudWorkspaceSummary = {
    ...readCloudItemGroupProjection(value),
    ...(typeof value.defaultModelDefinitionId === 'string'
      ? { defaultModelDefinitionId: value.defaultModelDefinitionId }
      : {}),
    // CAN-3898: the server's Chats placement hint, omitted unless set.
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
    // A created workspace is empty today; project whatever it does carry.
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

/**
 * A model to send that the user did not pick, or nothing when the owner's
 * model library locks it. The server reads any named model as an explicit
 * selection and refuses a locked one; with none named it pins the allowlisted
 * fallback itself.
 */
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

/**
 * A repository create's outcome on the command bus (REG-3021). The id rides
 * `result.workspaceId` whenever the project exists, like a Cowork create, so a
 * host can land on it; a failure carries its fixed copy, typed code and
 * allowlisted details. Callers that need the four-way outcome use
 * `createRepositoryWorkspace` instead.
 */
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

/**
 * Queue `run` behind the work already queued for `chatId` and publish the
 * resulting tail on `chains`, so overlapping calls for one chat settle in call
 * order. The caller still sees its own rejection; the published tail never
 * rejects, so a waiter only ever waits.
 */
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
    const transcriptMessages = view.transcript.flatMap((row) => row.projected);
    next = {
      ...next,
      chatMessages: [
        ...next.chatMessages.filter(
          (message) => message.localChatId !== summary.chatId,
        ),
        ...transcriptMessages,
      ],
    };
  }
  return next;
}

/**
 * Order-insensitive identity of a selection. The server answers a chat's
 * effective selection with the workspace defaults first (REG-3015), so the
 * composer's own ordering of the same refs must not read as a change.
 */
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

/** Chat collection of one cloud workspace, addressed by its Core external id. */
function chatsPathFor(workspaceExternalId: string): string {
  return `/cloud/workspaces/${encodeURIComponent(workspaceExternalId)}/chats`;
}

export interface UseCloudWorkspacesInput {
  readonly trashEnabled?: boolean;
  /** Resolved `canopy-cloud-agents` flag. False keeps the hook fully inert. */
  readonly enabled: boolean;
  readonly isGuest?: boolean;
  readonly accountKey?: string;
  readonly authGeneration?: string;
  readonly organizationIds?: readonly string[];
  /** Active owned Cloud workspace whose owner scopes the model catalog. */
  readonly activeWorkspaceId?: string;
  /** Active shared Cloud workspace's organization owner. */
  readonly activeOrganizationId?: string;
  /**
   * The shared chat a `/chat/<chatId>` load was authorized for (REG-3030).
   * Listed from the bootstrap until shared-chat discovery lists it itself.
   */
  readonly routeSharedChat?: ChatRouteSharedChat;
  /**
   * The chat a `/chat/<chatId>` load opens (REG-3030). It is the selected
   * chat until the first bootstrap has loaded it: the saved selection is
   * shared by every tab, so it may name another chat.
   */
  readonly routeChatId?: string;
  /**
   * The account's Cloud Git gate (`isCloudGitEnabled`), resolved on
   * the server. With `worktreeCreationAvailable` it gates only NEW repository
   * worktrees (REG-3022). Default false.
   */
  readonly cloudGitEnabled?: boolean;
  /**
   * The deployment's readiness for new repository worktrees, as the server
   * projects it; the browser never reads the environment itself. Default
   * false.
   */
  readonly worktreeCreationAvailable?: boolean;
  /**
   * The server refused an explicit model selection for library access. The
   * host opens the matching recovery; the selection itself is not applied.
   */
  readonly onModelLibraryRefusal?: (refusal: CloudModelLibraryRefusal) => void;
  /**
   * Cloud terminals through the web core connection (CAN-6094): `false` (the
   * default) keeps the sandbox PTY socket; otherwise the connection, `null`
   * while it is not open yet.
   */
  readonly durableTerminals?: DurableTerminalConnection | null | false;
  /**
   * The web core connection while `canopy-web-core-client` is on (CAN-6093):
   * the actions it serves with the route's contract go through it, and fail
   * `unavailable` while it is offline. Null keeps every route.
   */
  readonly webCore?: WebCoreConnection | null;
  /**
   * `canopy-web-core-client` is on for this viewer. Known before `webCore`
   * connects, so the bound chat set is never "every chat" with the flag on.
   */
  readonly webCoreEnabled?: boolean;
  /**
   * The server-only provider-keys flag is on for this viewer: the client
   * reports the `providerApiKeys` capability (CAN-7502).
   */
  readonly providerApiKeys?: boolean;
}

interface InitialCloudShell {
  readonly shell: BootstrapShellData;
  /** `null` for provisional rows: the catalog is still on its way. */
  readonly catalog: CloudModelCatalogData | null;
  /** Rows alone; the bootstrap composes stage one when the reads land. */
  readonly provisional: boolean;
  readonly shellState: RemoteControlSessionShellState;
  readonly policyFallbackModelId: string | undefined;
  readonly pendingChatIds: readonly string[];
}

/**
 * The state the bootstrap's stage-one commit would produce for `fetched` on a
 * fresh mount (no transcripts, no confirmed mutations yet), so a page that
 * hydrates from first-screen stage one renders what that commit renders.
 */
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
      // As the projection withdraws a catalog that is not this owner's.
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

/** How long announced chats gather before one projection reload. */
const CLOUD_CHAT_ANNOUNCEMENT_DELAY_MS = 250;

/** Someone waiting for a refetch's rows, by the reload revision it asked for. */
interface ListingWaiter {
  readonly revision: number;
  /** `listed`: the rows were published; false when the read failed. */
  readonly settle: (listed: boolean) => void;
}

/** Settles the waiters `revision` answers; returns the ones still waiting. */
function settleListingWaiters(
  waiters: readonly ListingWaiter[],
  revision: number,
  listed: boolean,
): ListingWaiter[] {
  return waiters.filter((waiter) => {
    if (waiter.revision > revision) return true;
    waiter.settle(listed);
    return false;
  });
}

/** Runs `work` once the browser is idle; returns the cancel. */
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
  isGuest = false,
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
  // Reads waiting for the connection, which chat-page opens after mount.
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
  // Refused for good, the routes serve the page instead (CAN-6859).
  const webCoreOffline =
    (webCoreSnapshot?.state === 'offline' &&
      !webCoreRefused(webCoreSnapshot)) ||
    webCoreSnapshot?.state === 'closed';
  // Background chats with the flag on (CAN-6092): which keep a REST binding,
  // and the cowork tasks working without one.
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
    !isGuest &&
    accountKey !== undefined &&
    String(organizationAccount.accountId) === accountKey &&
    organizationAccount.personalOrganizationId !== null;
  // The server's answer for this page load's chat link (`withRouteSharedChat`).
  // A ref rather than an effect dependency: it only shapes the bootstraps, and
  // is dropped once discovery lists the chat itself, after which a listing
  // without it means the share has ended.
  const routeSharedChatRef = useRef(routeSharedChat ?? null);
  // Stage one as the server rendered it from the first screen's reads, so the
  // chrome hydrates already filled. The bootstrap below takes it in place of
  // its own stage-one requests, then loads transcripts as usual.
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
  // A combine that finished before this load (Add repository): the first
  // screen already lists the worktree in its new project, and what this
  // browser kept under the old one is discarded before anything renders.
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
        // A Cowork task's row is its task chat's, and a repository row is
        // its worktree's (REG-3022): both are `cloud:task:<externalId>`.
        else
          await terminalRuntime.purgeWorktrees([
            cloudWorktreeLocalId(item.externalId),
          ]);
      }
    },
    [terminalRuntime],
  );

  // Chats opened before the transcript fan-out registered its activation,
  // oldest first (CAN-3751). A surface that renders from first-screen rows
  // opens its chat at hydration, before the fan-out starts; those openings
  // are kept and the fan-out treats them as opened chats: loaded first and
  // published the moment they land. The state keeps their bindings out of
  // the background until the fan-out has taken them over.
  const earlyActivationsRef = useRef<string[]>([]);
  const [earlyActivatedChatIds, setEarlyActivatedChatIds] = useState<
    readonly string[]
  >([]);
  /** Every chat opened on this page; a reconnect re-reads them (CAN-6278). */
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
  // A chat a reconnect held, shown on screen: read in the background.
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
  // The reads' stage one, with the inputs `initial` was built with.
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
  // The first screen's reads, when they were still on their way at mount: the
  // first bootstrap waits for them instead of making stage one's requests.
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
  // Background tasks live in their own store; an account's never outlive it.
  useEffect(() => {
    cloudAgentTaskStore.reset();
    cloudWakeStore.reset();
    conversationV2SendRefusals.reset();
    cloudInteractionStore.reset();
    cloudAgentTaskReconciler.reset();
  }, [accountKey]);
  // Questions and approvals follow it while it serves the chat (CAN-6092):
  // a bound v2 chat, as the web core snapshot holds no v1 chat's questions.
  useEffect(
    () =>
      cloudInteractionStore.connectWebCore(
        () => webCoreRef.current,
        (chatId) =>
          boundConversationsRef.current.get(chatId)?.view.binding
            ?.protocolVersion === 2
            ? webCoreChatTarget(shellStateRef.current, chatId)
            : null,
      ),
    [],
  );
  // Task reads and stop controls follow the page's web core (CAN-6107).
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
  // Stage one of the same bootstrap, committed before the transcript fan-out.
  // It is what makes the client (and therefore the chrome's commands) exist
  // ahead of `bootstrap`; everything transcript-derived still keys off the
  // full one, so the rebuild gate and snapshot-authority reporting are
  // unchanged.
  // Tagged with the account it was listed for. A shell the page hydrated
  // with was listed for the signed-in account.
  const [taggedBootstrapShell, setTaggedBootstrapShell] = useState<{
    readonly accountKey: string | undefined;
    readonly shell: BootstrapShellData;
  } | null>(() =>
    initial === null ? null : { accountKey, shell: initial.shell },
  );
  const bootstrapShell = taggedBootstrapShell?.shell ?? null;
  const [clientShellLoaded, setClientShellLoaded] = useState(false);
  // The listing as this account's work reads it: the previous account's
  // stays on screen until the new one lands, but nothing follows its
  // worktrees meanwhile (REG-3022).
  const accountBootstrapShell =
    taggedBootstrapShell?.accountKey === accountKey ? bootstrapShell : null;
  // Released once a stage-one commit has landed. The chats' bindings mount in
  // that commit and discover their chats in its effects, which run before this
  // hook's; a fan-out started after them reuses those answers.
  const stageOneCommitWaitersRef = useRef<(() => void)[]>([]);
  // Waiting for a refetch's rows (REG-3091): settled once a generation at
  // least that new projects its rows, or fails.
  const listingWaitersRef = useRef<ListingWaiter[]>([]);
  useEffect(() => {
    const waiters = stageOneCommitWaitersRef.current;
    stageOneCommitWaitersRef.current = [];
    for (const release of waiters) release();
  }, [taggedBootstrapShell]);
  // Read from the stage-one publish, which runs outside render: the preview
  // projection reuses the transcripts already on screen so a REFETCH does not
  // blank every open chat for the length of its fan-out.
  const latestBootstrapRef = useRef<BootstrapData | null>(null);
  // The model catalog, held apart from the rows it arrived with: it is scoped
  // to the selected target's owner (CAN-3464), so a target change refetches it
  // alone. State and ref move together — the state drives the picker, while
  // the ref is what an in-flight bootstrap reads when its transcripts land.
  const [modelCatalogData, setModelCatalogData] =
    useState<CloudModelCatalogData | null>(initial?.catalog ?? null);
  const modelCatalogDataRef = useRef<CloudModelCatalogData | null>(
    initial?.catalog ?? null,
  );
  const [catalogIdentity, setCatalogIdentity] = useState(modelLibraryIdentity);
  if (catalogIdentity !== modelLibraryIdentity) {
    // A held access answer belongs to its account/auth generation. Withdraw
    // it before painting another account, even while its bootstrap is delayed.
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
  // The owner scope a bootstrap fetches its catalog for. A ref, so that a
  // target change is not a bootstrap dependency (CAN-2837).
  const catalogScopeRef = useRef(catalogScope);
  // The scope of the catalog an in-flight bootstrap is bringing, so the
  // catalog refetch does not ask for the same one twice.
  const bootstrapCatalogScopeRef = useRef<CloudModelCatalogScope | null>(null);
  // The held catalog the projection currently carries, or null while it
  // carries none (nothing built yet, or the previous owner's was withdrawn).
  const projectedCatalogDataRef = useRef<CloudModelCatalogData | null>(
    initial?.catalog ?? null,
  );
  // The chat rows the latest bootstrap listed, from its stage-one publish on:
  // which chats name no model is known before any transcript lands.
  // The workspace stream binds the session user when it opens, and the page
  // stays mounted across an account switch or re-auth, so the stream belongs
  // to one identity: the one whose bootstrap last settled, with the position
  // that bootstrap was listed at.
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
  // Chats (local ids) whose current transcript request has not settled. Their
  // composer is rendered read-only: stage one also precedes
  // `activeStreamsByChat` and the stream reattach it drives, so a mid-stream
  // chat would otherwise read as idle with a live composer during the fan-out.
  // Chats the latest bootstrap listed but did not select. Their conversation
  // bindings discover at low priority, behind the first screen's requests.
  // A shell the page hydrated with mounts its bindings on the first render,
  // so they start out knowing the same.
  const routeChatIdRef = useRef(
    routeChatId === undefined ? undefined : cloudChatLocalId(routeChatId),
  );
  const [backgroundBindingChatIds, setBackgroundBindingChatIds] = useState<
    ReadonlySet<string>
  >(() =>
    backgroundChatIdsOf(
      initial?.pendingChatIds ?? [],
      routeChatIdRef.current ?? persistedSelectedChatId(),
    ),
  );
  const [transcriptPendingChatIds, setTranscriptPendingChatIds] = useState<
    readonly string[]
  >(() => initial?.pendingChatIds ?? []);
  // Chats New Task created with a first message the shell is still sending.
  // The send waits for the chat's conversation binding before anything of the
  // message shows, so until that send settles the chat reads as loading, not
  // as an empty chat: a ready binding alone does not release it.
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
  // Read by the stream-resume effect without re-running it.
  const protocolVersionByChatRef = useRef(protocolVersionByChat);
  protocolVersionByChatRef.current = protocolVersionByChat;
  // Chats whose listed v2 session Core refused and REST discovery found v1
  // (CAN-6744): never v2 again on this page, and the fan-out discovers them.
  const [refusedListedV2, setRefusedListedV2] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  // Read by the bootstrap fan-out, whose effect runs after this one.
  const refusedListedV2Ref = useRef(refusedListedV2);
  useEffect(() => {
    refusedListedV2Ref.current = refusedListedV2;
  }, [refusedListedV2]);
  // Partial transcript publishes intentionally update `bootstrap` per chat.
  // Keep the operation-level rebuild gate held until the whole generation has
  // either completed or failed.
  const [bootstrapSettlementRevision, setBootstrapSettlementRevision] =
    useState(0);
  const [answeredFileSourceRevision, setAnsweredFileSourceRevision] =
    useState(0);
  const [terminalSessionsByChat, setTerminalSessionsByChat] = useState<
    Readonly<Record<string, TerminalCloudChat>>
  >({});
  // The projection the surface renders: a full build of the latest bootstrap,
  // then PATCHED in place by creates (REG-2798). State and ref move together —
  // the state drives rendering, while the ref is what the client reads, so a
  // stream attached in the same tick as a create already sees the new chat.
  const [baseShellState, setBaseShellState] =
    useState<RemoteControlSessionShellState | null>(
      initial?.shellState ?? null,
    );
  const [streamingActivity, setStreamingActivity] =
    useState<CloudStreamingActivity>({
      bootstrapActiveChatIds: [],
      optimisticPendingChatIds: [],
      liveMessages: new Map(),
      compactingChatIds: [],
    });
  /** Chats whose web core thread runs a turn (CAN-6509); none flag off. */
  const [threadRunningChatIds, setThreadRunningChatIds] = useState<
    ReadonlySet<string>
  >(() => new Set());
  /**
   * The same, read by the interactions dock's activity: a chat bound from
   * its thread has no REST stream to say a turn runs (CAN-6509).
   */
  const threadRunningRef = useRef(new Set<string>());
  /** Each v2 chat's activity as its binding last showed it. */
  const viewActivityRef = useRef(
    new Map<
      string,
      { readonly running: boolean; readonly attached: boolean }
    >(),
  );
  /**
   * Chats whose outbox holds a prompt to deliver, and chats a command waits
   * on (CAN-6092): they keep their binding.
   */
  const [deliveringChatIds, setDeliveringChatIds] = useState<
    ReadonlySet<string>
  >(() => new Set());
  /** Chats whose binding still discovers or restores its outbox: bound too. */
  const [discoveringChatIds, setDiscoveringChatIds] = useState<
    ReadonlySet<string>
  >(() => new Set());
  const [awaitedChatIds, setAwaitedChatIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  // Counted, so overlapping commands on one chat release it once all settle.
  const bindingHoldsRef = useRef(new Map<string, number>());
  /** Keeps `chatId` bound until the returned release runs (CAN-6092). */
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
      bootstrapActiveChatIds: current.bootstrapActiveChatIds.filter(
        (activeChatId) => activeChatId !== chatId,
      ),
      optimisticPendingChatIds: current.optimisticPendingChatIds.filter(
        (activeChatId) => activeChatId !== chatId,
      ),
      liveMessages: new Map(
        [...current.liveMessages].filter(
          ([, event]) => event.chatId !== chatId,
        ),
      ),
      compactingChatIds: current.compactingChatIds.filter(
        (activeChatId) => activeChatId !== chatId,
      ),
    }));
  }, []);
  const setChatStreamingStatus = useCallback(
    (chatId: string, status: 'compacting' | null): void => {
      setStreamingActivity((current) => {
        const isCompacting = current.compactingChatIds.includes(chatId);
        if ((status === 'compacting') === isCompacting) return current;
        return {
          ...current,
          compactingChatIds:
            status === 'compacting'
              ? [...current.compactingChatIds, chatId]
              : current.compactingChatIds.filter(
                  (activeChatId) => activeChatId !== chatId,
                ),
        };
      });
    },
    [],
  );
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
  // Pull requests of repository worktrees (REG-3025): only with the caller's
  // Cloud Git gate, never for a guest (the routes refuse guests anyway).
  const pullRequests = useCloudPullRequests({
    enabled: enabled && cloudGitEnabled && !isGuest,
    scopeKey: `${accountKey ?? ''}:${String(authGeneration)}`,
    isMultiRepoWorktree,
    webCore: webCoreRef,
    readShell: readCloudShellState,
  });
  const onPullRequestTurnEnded = pullRequests.onTurnEnded;
  // Changed files of repository worktrees (REG-3024): read only while the
  // Cloud Git gate is open, never waking a sandbox.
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
  // Who may take the banner back, and what they said: only the worktree
  // lifecycle names an owner (a paused archive, by worktree and block, never
  // by its text, since two worktrees can share a name). Any other write
  // replaces the message, so the owner's later clear finds it changed and
  // leaves it.
  const sendErrorOwnerRef = useRef<{
    readonly owner: string;
    readonly message: string;
  } | null>(null);
  /** Says a message the lifecycle may later take back by `owner`. */
  const reportOwnedSendError = useCallback(
    (message: string, owner?: string): void => {
      sendErrorOwnerRef.current =
        owner === undefined ? null : { owner, message };
      setSendError(message);
    },
    [],
  );
  /** Takes back the owner's message, unless another replaced it since. */
  const clearOwnedSendError = useCallback((owner: string): void => {
    const said = sendErrorOwnerRef.current;
    if (said?.owner !== owner) return;
    sendErrorOwnerRef.current = null;
    setSendError((current) => (current === said.message ? null : current));
  }, []);
  const [modelRoutingNotice, setModelRoutingNotice] =
    useState<CloudModelRoutingNotice | null>(null);
  // One notice per prune (REG-3042): set by the response that pruned, and
  // gone once dismissed or once the chat's next response prunes nothing.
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
  // Retained across failed requests so an ambiguous retry converges on the
  // same Canopy row and Core idempotency key instead of creating a second fork.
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
  // Per-chat model choice mirrored for the next send after immediate persistence.
  const modelByChatRef = useRef(new Map<string, string>());
  // Successful model PATCHes newer than an in-flight bootstrap snapshot. The
  // bootstrap applies these as overlays so a response that read the old chat
  // row cannot visually undo a mutation that committed while it was loading.
  const modelMutationRevisionRef = useRef(0);
  const confirmedModelMutationsRef = useRef(
    new Map<string, ConfirmedModelMutation>(),
  );
  // Live usage and compaction patches newer than an in-flight bootstrap
  // snapshot. A rebuild hydrates usage from the transcript rows it read, so
  // turns that finished after that read must be folded back in.
  const usageMutationRevisionRef = useRef(0);
  const confirmedUsageMutationsRef = useRef(
    new Map<number, ConfirmedUsageMutation>(),
  );
  // Successful creates newer than an in-flight bootstrap snapshot. Transcript
  // fan-out rebuilds the projection as each chat settles, so it must replay an
  // entity created after that older workspace list was read.
  const shellEntityMutationRevisionRef = useRef(0);
  const confirmedShellEntityMutationsRef = useRef(
    new Map<string, ConfirmedShellEntityMutation>(),
  );
  /**
   * The row and transcript each chat's catalog-decided fields derive from: the
   * latest bootstrap's rows, with the transcripts and harness bindings read so
   * far, plus the chats created since. A chat with a pick or an accepted send
   * of this session is left out: its summary already carries that result, and
   * the row read before it would undo it. That chat is therefore not repaired
   * if it was last projected while another owner's catalog was held; the next
   * bootstrap re-reads it.
   */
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
    // Bootstrap rows last: where both name a chat, the row read later wins.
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
  // Per-chat thinking override chosen via the composer; applied on the next
  // send just like the model override above.
  const thinkingByChatRef = useRef(new Map<string, ThinkingUpdate>());
  const fastModeByChatRef = useRef(new Map<string, boolean>());
  /** Projected ids of chats shared with this viewer (recipient side). */
  const sharedRecipientChatIdsRef = useRef(new Set<string>());
  const thinkingMutationRevisionByChatRef = useRef(new Map<string, number>());
  const fastModeMutationRevisionByChatRef = useRef(new Map<string, number>());
  /**
   * The model to pin when the persona default is blocked or unavailable under
   * an org model policy and the member has not picked one — the first ALLOWED model in
   * catalog order, matching the desktop fallback rule so the two surfaces land
   * on the same row.
   *
   * `undefined` in every other case, including an unseeded default: sending no
   * override is correct there and pinning would freeze today's default instead
   * of following the persona.
   *
   * A ref, not derived state, because the send callback is created once and
   * would otherwise capture a stale bootstrap.
   */
  const policyFallbackModelRef = useRef<string | undefined>(
    initial?.policyFallbackModelId,
  );
  // Per-chat capability-save chain (REG-2782). The picker's Save fires its PUT
  // without the composer awaiting it, so the mutations are serialized here and
  // the next send waits on the tail: a message posted right after a Save must
  // carry the bundle that Save staged, not the previous one. Entries never
  // reject — a failed save is reported through its own command — so a waiter
  // only ever waits.
  const capabilitySavesRef = useRef(new Map<string, Promise<void>>());
  // Per-chat legacy send/model chain (REG-2782). A message POST can carry a staged
  // bundle to Core, and model PATCHes affect which model its turn uses. Keep
  // operations in invocation order. Recovery-failure and edited-row races are
  // undefined in v1; conversation v2 owns canonical queue admission/mutation.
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
  // Resume cursors carried across a client rebuild; the stream-resume effect
  // below documents and consumes them. Declared here because a failed archive
  // also writes to it (`restoreRetiredChats`).
  const streamCursorsRef = useRef<ReadonlyMap<string, string | undefined>>(
    new Map(),
  );
  const agentSessionByChatRef = useRef(new Map<string, string>());
  const unmountedRef = useRef(false);
  // See `ActiveArchive`: pending archives retain recovery state for rollback.
  const activeArchivesRef = useRef(new Map<string, ActiveArchive>());
  // Queued credit holds live apart from the recovery notice: Dismiss hides
  // the notice, but every queued row in a held chat stays unsendable until a
  // recheck confirms funding. A release never sends; only an explicit retry
  // does (CAN-4450).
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
  /** Lifts `chatId`'s hold; with `revision`, only that hold. */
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
      // The org pool that can fund this chat is its workspace owner's
      // (CAN-3463), so recovery asks about that workspace. A chat not yet in
      // the snapshot (a create still settling) asks about the wallet only.
      const workspace = latestBootstrapRef.current?.workspaces.find(
        (workspace) =>
          workspace.chats.some(
            (chat) =>
              chat.externalId === chatId ||
              cloudChatLocalId(chat.externalId) === chatId,
          ),
      );
      const workspaceExternalId = workspace?.externalId;
      // The typed refusal remains retryable when recovery metadata is
      // unavailable; a queued hold stays until a recheck confirms funding.
      // The shared read bounds a hung request (15 s), which settles the same
      // way as a failed one.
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
      // Only the hold this recheck started under may change: a newer
      // refusal or an account switch replaced it.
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
      // A 402 reached the fallback: say whether the pre-send gate saw this
      // send (CAN-7493), and forget every memoized funded answer.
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
        // A binding that closed meanwhile keeps its rows; their Retry is
        // refused again and the notice offers the key once more.
        creditHoldLogger.warn('retarget_credit_held_failed', {
          chatId: localChatId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    },
    [releaseQueuedCreditHold],
  );
  /** Funding may have changed: recheck the notice's chat and every hold. */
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
  // A hold whose notice was dismissed, or that belongs to another chat, keeps
  // rechecking on the notice's triggers. Funding added elsewhere is seen only
  // when one of them fires: there is no realtime funding signal.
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
  // Holds belong to one account and session: a switch drops them, and a late
  // recheck from before it finds no matching revision.
  useEffect(() => {
    writeQueuedCreditHolds((holds) => (holds.length === 0 ? holds : []));
    if (creditRecoveryOriginRef.current === 'queue') dismissCreditRecovery();
  }, [streamIdentity, writeQueuedCreditHolds, dismissCreditRecovery]);
  // A removed chat no longer owns a recovery hold. Retiring it also fences
  // replies to a previous incarnation of the chat from releasing a new hold.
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
  // Expected local title for chats awaiting background naming. A refresh may
  // advance only the title it last applied, preserving concurrent user edits.
  const pendingTitleUpgradesRef = useRef(new Map<string, string>());
  const unnamedChatsRef = useRef(new Set<string>());
  const titleRefreshesRef = useRef(new Map<string, AbortController>());
  const cancelTitleRefresh = useCallback((chatId: string): void => {
    titleRefreshesRef.current.get(chatId)?.abort();
    titleRefreshesRef.current.delete(chatId);
    pendingTitleUpgradesRef.current.delete(chatId);
  }, []);
  // The shell follows every fulfilled Archive Session with an id-less
  // `scope:overview` refresh (`RemoteControlShell.handleArchiveWorktree`): on the
  // desktop leg that snapshot is what takes the row off the list. The page
  // routes an id-less command here whenever the desktop half is not on screen
  // (`chat-page.tsx`, `idLessFallback`), and here a confirmed archive has
  // ALREADY reconciled the projection — honouring the refresh would rebuild
  // the client, and every stream open on it, for nothing (CAN-2837). The same
  // holds for the refresh that follows a repository worktree's label, Hide or
  // Show (`RemoteControlShell.handleUpdateWorktree`), whose answer is patched in
  // (REG-3022); a rebuild there also re-reads every transcript, and one whose
  // turn the page holds only live then lists each message twice. Armed by a
  // confirmed archive or a patched worktree edit, consumed by the next
  // overview request, and cleared by any other bus command so a genuine
  // refresh is never swallowed.
  //
  // The follow-up carries nothing that ties it to its command (no target, the
  // same `{scope, refresh}` payload every overview refresh uses), so it is
  // recognised by WHEN it arrives: the shell dispatches it from the command's
  // own continuation, within the task that answered the command.
  // The timer bounds the answer to that task. With a desktop leg on screen the
  // page routes the follow-up there instead and it never reaches this hook;
  // an answer left armed would then swallow the next genuine overview request
  // (the desktop leg gone, a rename's refresh), so it expires on its own.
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
  // See `ChatRetirement`. Written by `retireChats` / `restoreRetiredChats` /
  // a confirmed archive, read by the send continuation.
  const retirementByChatRef = useRef(new Map<string, ChatRetirement>());
  /**
   * `streamAfter` cursors of sends accepted while their chat was retired: the
   * turn runs server-side with no stream on it. A refused archive hands them
   * to the rollback rebuild, which resumes the turn from there even when the
   * rollback bootstrap cannot read liveness; a confirmed archive drops them.
   */
  const retiredSendCursorsRef = useRef(new Map<string, string | undefined>());
  // Chat creates on the wire may still land inside an active archive.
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
      // Browser storage is a best-effort cross-tab guardrail.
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
  // Highest capability-state version applied per chat (REG-2782). The server
  // stamps every capability-state answer — the capabilities PUT and the
  // messages POST alike — with the database version it holds, so the two are
  // ordered against each other by that number rather than by which one the
  // network happens to deliver last. A response below the high-water mark is
  // stale and dropped; a response at or above it is the newer state and wins,
  // even when a save resolved while its POST was still in flight.
  const capabilityStateVersionRef = useRef(new Map<string, number>());
  // Every command id sendCommand has resolved, surfaced through the state
  // prop: the shell's "waited command" machinery (New Task control hydration,
  // create/refresh reconciliation) polls state.completedCommandIds instead of
  // trusting the returned promise alone. Bounded tail like the relay's.
  const [completedCommandIds, setCompletedCommandIds] = useState<string[]>([]);
  // A create can commit server-side while its response is lost. Hold the UUID
  // across a retry of the same draft so the unique workspace row is the claim,
  // just as optimistic chat ids make chat creation idempotent.
  const workspaceCreateClaimRef = useRef<{
    readonly name: string;
    readonly blueprintSeedKey: string;
    readonly ownerKey: string;
    readonly externalId: string;
  } | null>(null);
  const recordCompletedCommand = useCallback((commandId: string): void => {
    setCompletedCommandIds((prev) => [...prev.slice(-49), commandId]);
  }, []);
  // Terminal failures of commands that answered before their work finished,
  // surfaced through the state prop the shell's waited-command machinery
  // reads (`failedCommandErrors`). Today only a repository New Task whose
  // pending worktree never produced its first chat (REG-3022). Bounded tail.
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
  // How each project executes (REG-3021), keyed by local id: projects created
  // since the last bootstrap, which the bootstrap rows then extend. The ref is
  // what the command guard reads, so a project created in this tick is
  // already refused before the state that renders it commits.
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

  // Read through refs so `applyShellState` keeps one identity.
  const accountKeyRef = useRef(accountKey);
  accountKeyRef.current = accountKey;
  const terminalRuntimeRef = useRef(terminalRuntime);
  terminalRuntimeRef.current = terminalRuntime;

  const applyShellState = useCallback(
    (next: RemoteControlSessionShellState | null): void => {
      // A listing cannot repeat the create route's credit refusal. Keep
      // its recovery while that same server-owned message is still held.
      const creditRefusals = new Map(
        (shellStateRef.current?.worktrees ?? [])
          .filter(
            (row) =>
              row.cloudFirstMessage?.error?.code === INSUFFICIENT_CREDITS_CODE,
          )
          .map((row) => [row.localId, row.cloudFirstMessage] as const),
      );
      if (next !== null && creditRefusals.size > 0) {
        next = {
          ...next,
          worktrees: next.worktrees.map((row) => {
            const previous = creditRefusals.get(row.localId);
            return (row.cloudFirstMessage?.status === 'held' ||
              row.cloudFirstMessage?.status === 'sending') &&
              row.cloudFirstMessage.error === null &&
              previous?.chatId === row.cloudFirstMessage.chatId &&
              previous.error?.code === INSUFFICIENT_CREDITS_CODE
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
        // A worktree the listing now shows in another project was moved by
        // an Add repository combine: it lands there fresh, so what this
        // browser kept under the old project is discarded.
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
          // shortcut: keyed by worktree, so a fresh terminal another tab
          // already opened there loses its saved copy until that tab's next
          // save; key the discard by project if that ever matters.
          void terminalRuntimeRef.current
            ?.purgeWorktrees([move.worktreeLocalId])
            .catch(() => {
              // Best effort: nothing reads the old project's history again.
            });
        }
      }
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

  /**
   * Apply a create patch. The patches are pure and guarded against re-applying
   * an entity the projection already has, so a retried command cannot duplicate
   * a row. Reports `false` when there is nothing to patch yet (the bootstrap is
   * still in flight, or failed) — the caller then refetches, because a create
   * with no projection to land in would otherwise be invisible.
   */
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
  /**
   * The highest DTO revision applied per repository worktree (REG-3022),
   * including the one whose answer took the row away. A row gone from the
   * projection has no revision of its own to order against, so without this
   * a late, older answer would put it back.
   */
  const worktreeRevisionFloorRef = useRef(new Map<string, number>());
  /**
   * The worktree lifecycle (REG-3022 C7) keeps every worktree answer this
   * page applies, and archives repository worktrees and reads a project
   * archive's refusal on the page's behalf. Bound once that hook runs below.
   */
  const worktreeLifecycleRef = useRef<Pick<
    CloudWorktreeLifecycleState,
    | 'archiveRepositoryWorktree'
    | 'observeWorktree'
    | 'noteProjectArchiveRefusal'
    | 'lifecycle'
    | 'readWorktree'
  > | null>(null);
  /** The create follow (B9), for the lifecycle hook that runs before it. */
  const worktreeCreationControlRef = useRef<CloudWorktreeCreationControl>({
    follow: () => undefined,
    abandon: () => undefined,
    holds: () => false,
  });

  /**
   * Put a repository worktree answer on screen (REG-3022): a create, a
   * metadata PATCH, a pending create's read, or the worktree a chat read
   * carries. Ordered by the DTO `revision` (D15), so an older answer never
   * rolls a row back, and recorded as a confirmed mutation so a bootstrap
   * that read the listing before it cannot drop it.
   *
   * A row that is no longer active leaves, and an archive tombstone is
   * recorded for it, so neither a stale bootstrap nor a late chat insert can
   * bring it back. Every tombstone that covers the row or its project is
   * replayed over the patch for the same reason. Reports whether a projection
   * took the answer.
   */
  const patchWorktreeRow = useCallback(
    (worktree: CloudWorktreeSummaryDto): boolean => {
      const worktreeLocalId = cloudWorktreeLocalId(worktree.externalId);
      const workspaceLocalId = cloudWorkspaceLocalId(worktree.workspaceId);
      // Bootstrap and live projections can advance the canonical row without
      // going through this callback. Reject an older DTO before recording a
      // floor or tombstone: the row patch alone cannot undo those side effects.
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
      // An archive this page is still waiting out holds the row off screen
      // (REG-3022 C7): an answer that still shows it live (a chat read
      // during the job) must not put it back. Not recorded as a floor, so
      // the archive's own answer can still restore the row if it blocks.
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
        // Newer than the answer that took the row away: restored. Only
        // answers record a repository row's removal, so this one stands.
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

  // The live typed client also owns the root-to-chat pins used by read/save.
  // It is set after the client memo commits, before any Files interaction.
  const clientRef = useRef<CloudCanopyClient | null>(null);
  const boundConversationsRef = useRef(new Map<string, BoundConversation>());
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
  // A withdrawn capability belongs to the account whose chat pruned it.
  useEffect(
    () => clearCloudCapabilityWithdrawals,
    [accountKey, authGeneration],
  );
  // Cloud Subagents reads (CAN-5206) belong to one account and generation.
  useCloudSubagentStoreAccountScope(accountKey, authGeneration);
  const v2ProvisionalKeysRef = useRef(new Map<string, string>());
  const v2SideEffectMapperStatesRef = useRef(new Map<string, MapperState>());
  const v2FailureTracker = useMemo(
    () => createConversationV2FailureTracker(),
    [],
  );
  // The composer took a refused send's draft back: its failed row goes, as
  // on desktop (CAN-6401). Until the chat's binding has restored its outbox
  // the store keeps asking; a row retried meanwhile, or refused again on a
  // later attempt, keeps its row.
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
          // The binding effect that refreshes the ref can lag rediscover(),
          // so read the resource itself when it is still the bound one.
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
        // A chat a command waits on binds even while hidden (CAN-6092).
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

  // The operation-level rebuild gate: held from `requestReload` until the
  // refetched generation has settled, awaited by every path that must not
  // run against a projection about to be replaced (sends, queue drains).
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
      // A drain parked for a rebuild runs once the refetched projection is in
      // (as sends do), and a chat with no row on this page takes no more turns
      // from it: an archive can have removed the chat between the moment a
      // drain was decided and the moment it runs (CAN-2837).
      await awaitRebuild();
      // A credit hold blocks every row in its chat, including rows behind
      // the refused head; a funded hold sends only on an explicit retry.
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
              // The cancel response only acknowledges Core's request. Wait for
              // the old stream to close so its late finish cannot settle the
              // promoted turn.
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

  // A held row outlives the page (CAN-4396): put this account's saved rows
  // back in their chats' queues, still waiting for their explicit retry.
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
    // Credit and legacy rows reconcile funding before enabling Retry. Known
    // model-policy refusals retain their existing retry behavior at any balance.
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

  /** A held row's saved copy follows its edits and leaves with it. */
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
      // Clearing a held chat's last row leaves nothing for its hold to guard.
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
      // A held row never sends from this attempt, even when the recheck it
      // starts finds credits: the next explicit Retry sends (CAN-4450).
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

  /**
   * Apply the worktree a chat read carries (REG-3022): `GET /cloud/chats/<id>`
   * answers a repository chat's worktree beside it, which is how a branch
   * renamed after the first turn reaches the row without a listing.
   */
  const applyChatReadWorktree = useCallback(
    (value: unknown): void => {
      if (value === undefined) return;
      const worktree = readWorktreeSummary(value);
      if (worktree !== null) patchWorktreeRow(worktree);
    },
    [patchWorktreeRow],
  );

  // Naming can trail a fast turn: the initial Core message read has a 60s
  // deadline and title inference adds up to 10s. Read at most eight times over
  // 90s, with a 100s hard deadline including fetches. Keep reading after an
  // intermediate derived title; only our own last-applied title may advance.
  // A repository chat's read also carries its worktree, applied as it comes.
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

  // Repository rows (REG-3022) whose branch the server may still rename after
  // a first turn (D7), keyed by the chat whose turn does it, with the branch
  // the row showed when the worktree was created.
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
  /** Expect a branch rename on this chat's row after its first turn. */
  const armWorktreeUpgrade = useCallback(
    (chatId: string): void => {
      const branch = worktreeBranchOfChat(chatId);
      if (branch !== undefined) {
        pendingWorktreeUpgradesRef.current.set(chatId, branch);
      }
    },
    [worktreeBranchOfChat],
  );
  /**
   * Once an armed chat's turn ends, read the chat (and with it its worktree)
   * on the title cadence until the row's branch moves on from the one armed,
   * or the cadence ends. A read the title collector already makes for the
   * same chat is not made twice: that collector applies the worktree too.
   */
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
              // The worktree alone, over the web core (CAN-6092); a
              // repository row's id is its CloudWorktree's.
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
        // During a rolling deployment an older server ignores statusOnly and
        // returns the complete bootstrap. Accept only that recognizable shape.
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
      // M3: a finished turn may have committed or pushed; refresh the PR of
      // a repository worktree whose card has been shown.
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
  /** Turn ends the REST stream and the chat's web core thread both report. */
  const turnEndGate = useMemo(() => createTurnEndGate(), []);
  const handleTurnTerminal = useCallback(
    (
      chatId: string,
      _status?: 'complete' | 'failed',
      turnId?: string,
    ): void => {
      if (turnEndGate.rest(chatId, turnId)) runTurnTerminal(chatId);
    },
    [runTurnTerminal, turnEndGate],
  );
  const handleTurnAnswered = useCallback((): void => {
    setAnsweredFileSourceRevision((revision) => revision + 1);
  }, []);
  // Files tab data: live or saved files projected into the shell state's fileRoots
  // + fileTree records (the activity panel reads state, not client queries).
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
  // Object identity is the source epoch. Resetting a root never reuses an
  // epoch, so pending work cannot become current again after cache reset.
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

  // A newer request supersedes only the same composite cache key. Distinct
  // directories may resolve in either order and must both remain cached.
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

  // Declared ahead of the bootstrap so a commit that changes both the target
  // and a bootstrap dependency fetches the catalog for the new owner.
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
    /**
     * Develop's REG-2922 debug-activity rebuild, lifted verbatim out of the
     * single `fetchBootstrap().then()` body it used to live in.
     *
     * It is transcript-derived, and this branch commits the shell BEFORE the
     * transcripts land, so it runs only on the final commit — the one that
     * corresponds to the completed bootstrap it was written against. Running it
     * on the stage-one preview would rebuild from empty `messagesByChat` and
     * drop every observation; running it per settled chat would rebuild
     * repeatedly from a partial fan-out, which the "cannot replace observations
     * received after it started" merge below assumes does not happen.
     */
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
            // A previous turn's settlement does not establish this turn's liveness.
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
      // A refresh cannot replace observations received after it started,
      // or disprove prior observations when a chat's liveness is unknown.
      for (const [chatId, activity] of debugActivityRef.current) {
        const observedAfterRequest =
          (debugActivityRevisionByChatRef.current.get(chatId) ?? 0) !==
          (debugActivityRevisionsAtStart.get(chatId) ?? 0);
        if (
          observedAfterRequest ||
          data.unknownStreamLivenessByChat[cloudExternalIdOf(chatId)]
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
    /**
     * Re-apply the model changes confirmed after this request began, which the
     * rebuilt-from-server projection would otherwise revert.
     *
     * `prune` is false for the stage-one preview: that commit is thrown away
     * by stage two, so dropping the settled entries there would leave the
     * authoritative rebuild with nothing to replay and flip the chip back.
     */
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
          // Insertion order is replay order, so an archive recorded after a
          // create removes what that create put back.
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
    /**
     * Usage folds are additive, so unlike the model and entity overlays a
     * replay must not re-add a turn the fetched transcript already contains.
     * A turn is matched to its persisted row by `sourceKey`; a compaction is
     * superseded once a later turn hydrated. Unmatched turns stay recorded
     * until a transcript carries their row.
     */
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
      // A turn the rebuilt transcript already accounts for: matched by row,
      // or (with no source key to match on) finished before this request read
      // the transcript. Any such turn supersedes an earlier compaction.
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
      // Projected here, not in a memo: creates patch this state in place, and a
      // memo would recompute (and so discard) every patch. A refetch rebuilds
      // from the server, then reapplies model mutations confirmed after that
      // request began. The catalog is the one HELD, not the one this request
      // fetched: the target may have moved to another owner while the
      // transcripts loaded, and its catalog refetch has then already landed.
      // If that refetch is still out, the held catalog only derives what each
      // chat is running and is withdrawn before the publish below.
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
      // Stream liveness is keyed by the chats the SNAPSHOT listed, but the
      // projection above is what decides which chats exist on this page: an
      // archive tombstone can have removed some of them (CAN-2837). A stream
      // for a chat with no row must neither be resumed — the resume effect
      // reacquires its cross-tab lease and reattaches it — nor count as
      // sidebar activity, so both maps are narrowed to the projected chats
      // before anything downstream reads them.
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
      const activeStreamsByChat = onlyProjectedChats(data.activeStreamsByChat);
      const unknownStreamLivenessByChat = onlyProjectedChats(
        data.unknownStreamLivenessByChat,
      );
      const terminalSessionsByChat = {
        ...Object.fromEntries(
          Object.keys(unknownStreamLivenessByChat).flatMap((chatExternalId) => {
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
        activeStreamsByChat,
        unknownStreamLivenessByChat,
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
      // Use a policy-filtered override for a blocked or unavailable default;
      // a genuinely unset default still leaves Core in charge (REG-2922).
      // Only when the default is BLOCKED, never when it is merely
      // unseeded — see `policyFallbackModelRef`.
      policyFallbackModelRef.current =
        heldCatalogProjection.policyFallbackModelId;
      setStreamingActivity((current) => {
        const settledAfterRequest = (chatId: string): boolean =>
          (streamSettlementRevisionByChatRef.current.get(chatId) ?? 0) !==
          (settlementRevisionsAtStart.get(chatId) ?? 0);
        const activityStartedAfterRequest = (chatId: string): boolean =>
          (streamActivityRevisionByChatRef.current.get(chatId) ?? 0) !==
          (activityRevisionsAtStart.get(chatId) ?? 0);
        const bootstrapActiveChatIds = new Set(
          Object.keys(activeStreamsByChat)
            .map(cloudChatLocalId)
            .filter((chatId) => !settledAfterRequest(chatId)),
        );
        const unknownChatIds = new Set(
          Object.keys(unknownStreamLivenessByChat).map(cloudChatLocalId),
        );
        for (const chatId of current.bootstrapActiveChatIds) {
          if (unknownChatIds.has(chatId)) {
            bootstrapActiveChatIds.add(chatId);
          }
        }
        return {
          bootstrapActiveChatIds: [...bootstrapActiveChatIds],
          optimisticPendingChatIds: current.optimisticPendingChatIds,
          liveMessages: new Map(
            [...current.liveMessages].filter(
              ([, event]) =>
                bootstrapActiveChatIds.has(event.chatId) ||
                unknownChatIds.has(event.chatId) ||
                settledAfterRequest(event.chatId) ||
                activityStartedAfterRequest(event.chatId),
            ),
          ),
          compactingChatIds: current.compactingChatIds.filter(
            (chatId) =>
              bootstrapActiveChatIds.has(chatId) ||
              unknownChatIds.has(chatId) ||
              activityStartedAfterRequest(chatId),
          ),
        };
      });
      // `projectedCatalogDataRef` is left alone: an offered catalog is already
      // the one projected, and a withdrawn projection stays withdrawn.
      applyShellState(
        heldCatalogProjection.offered
          ? nextShellState
          : withdrawShellStateModelCatalog(
              nextShellState,
              catalogChatSources(),
            ),
      );
      // Replace cached aliases only alongside this refresh's authoritative history.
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
        // V2's binding owns its canonical transcript, not this legacy history read.
        if (data.v2ChatsByExternalId[externalId] !== true)
          replaceConversationTranscript(chatId);
      }
      if (options.settledChatId !== undefined) {
        setTranscriptPendingChatIds((current) =>
          current.filter((chatId) => chatId !== options.settledChatId),
        );
      } else if (options.final) {
        // A chat the reconnect held stays gated until it is read.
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
    // The first bootstrap starts from the stage one the page hydrated with.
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
    // Stage one built from first-screen reads that landed after mount: its
    // bindings mount with it, after this run, and must discover first.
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
        // The target may have moved to another owner while this request was
        // out. A catalog already held for that owner outranks the one this
        // request fetched for the previous one.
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
        // The chrome commits HERE, once the requests already carry
        // everything it renders. Transcripts, live-stream cursors and terminal
        // sessions land in the follow-up commit below.
        policyFallbackModelRef.current =
          heldCatalogProjection.policyFallbackModelId;
        setTaggedBootstrapShell({ accountKey, shell: projectedShell });
        setClientShellLoaded(true);
        bootstrapWorkspacesRef.current = projectedShell.workspaces;
        listedRealtimeCursor = projectedShell.realtimeCursor;
        listedRealtimeStream = projectedShell.realtimeStream;
        const previous = latestBootstrapRef.current;
        // Every transcript request gates its chat until that generation's
        // messages and stream-liveness state publish. Cached messages remain on
        // screen during a refetch, but are not authoritative enough to send
        // against until the current request settles.
        const pendingChatIds = projectedShell.workspaces.flatMap((workspace) =>
          workspace.chats.map((chat) => cloudChatLocalId(chat.externalId)),
        );
        setTranscriptPendingChatIds(pendingChatIds);
        const previewCatalog = heldCatalogProjection.catalog;
        // Reuses the transcripts already held, so a refetch re-projects the
        // rows without blanking any open chat while its fan-out runs.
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
        // A chat already opened is the one on screen; it leads the fan-out
        // over the selection the browser restored.
        const earlyActivations = earlyActivationsRef.current;
        // Without a remembered tab, the row's own chat: a Cowork task's
        // task chat, or a repository worktree's first tab (REG-3022), whose
        // row id names the worktree rather than any chat.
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
        // Batched with the shell commit above, so the bindings that commit
        // mounts already know which chats nobody is looking at yet.
        setBackgroundBindingChatIds(
          new Set(
            [...backgroundChatIdsOf(pendingChatIds, selectedChatId)].filter(
              (chatId) => !activatedChatIds.has(chatId),
            ),
          ),
        );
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
                      // An opened chat shows its transcript the moment it lands.
                      openedChatIdsRef.current.add(chatId);
                      activatedChatIds.add(chatId);
                      backgroundTranscripts.flush();
                      activate(chatId);
                    };
                    showTranscriptRef.current = (chatId) => {
                      activate(chatId, 'low');
                    };
                    // Shown rows are watched afresh per fan-out: a read the
                    // last one dropped is asked again.
                    setTranscriptFanOuts((count) => count + 1);
                    // The chats opened before this fan-out could hear them. A
                    // reconnect also re-reads every chat opened on this page:
                    // a pane still showing one never asks again.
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
                  discoverProtocol:
                    accountKey !== undefined && authGeneration !== undefined,
                  trustListedProtocol: webCoreEnabledRef.current,
                  refusedListedV2: new Set(
                    [...refusedListedV2Ref.current].map(cloudExternalIdOf),
                  ),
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
          // Loaded: from here the selection the user moves to leads.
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
          // A fan-out that dies wholesale reports no per-chat settlement, so
          // release the gate here too rather than leaving those composers
          // read-only with nothing left to clear them.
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

  // Stage one carries the catalog, so the picker is populated from the same
  // commit that puts the composer toolbar on screen. A catalog fetched for
  // another owner is not offered: the picker stays empty until this owner's
  // lands.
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
    // Transcript-derived, so it stays on the FULL bootstrap: an empty binding
    // means "not answered yet", which is exactly the stage-one truth.
    executionHarnessBindingsByChatRef.current =
      bootstrap?.executionHarnessBindingsByChat ?? {};
  }, [bootstrap, modelSource, modelCatalog]);

  // A removed or purged worktree's Changed files go with it (REG-3024).
  useEffect(() => {
    if (baseShellState === null) return;
    retainWorktreeChanges(baseShellState.worktrees.map((row) => row.localId));
  }, [baseShellState, retainWorktreeChanges]);

  // A chat whose binding reports a send, a live reply or a delivery in flight
  // keeps it until that settles: unbinding mid-turn would leave its marks
  // unsettled and drop its queue (CAN-6092). A projected running turn alone
  // does not (CAN-6772).
  const activeBindingKey = activeBindingChatIds({
    optimisticPendingChatIds: streamingActivity.optimisticPendingChatIds,
    liveMessages: [...streamingActivity.liveMessages.values()],
    deliveringChatIds: new Set([...deliveringChatIds, ...awaitedChatIds]),
  }).join('\n');
  // The rail's rows on screen. A collapsed group's header shows its members'
  // activity unmounted.
  const shownWorktreeIds = useMemo(
    () =>
      new Set([
        ...background.shownWorktreeIds,
        ...collapsedGroupWorktreeIds(baseShellState?.workspaces ?? []),
      ]),
    [background.shownWorktreeIds, baseShellState?.workspaces],
  );
  // The chats the listing names v2 (CAN-6744): known with no discovery read,
  // unless Core refused the listed session and the chat turned out v1.
  // Flag off, nothing is taken from the listing.
  const listedV2 = useMemo(
    () =>
      webCoreEnabled
        ? listedV2ChatIds(bootstrapShell?.workspaces ?? []).filter(
            (chatId) => !refusedListedV2.has(chatId),
          )
        : [],
    [bootstrapShell?.workspaces, refusedListedV2, webCoreEnabled],
  );
  /**
   * The chats that keep a REST conversation binding (CAN-6092), derived in
   * render so no other chat binds before it is known. Null: every chat.
   * `discoveryOnly`: the bound chats held only because their protocol is
   * unknown; a v2 answer ends their binding at discovery, with no snapshot.
   */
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
        // A chat shared with this viewer has no web core thread.
        ...(bootstrapShell?.workspaces ?? []).flatMap((workspace) =>
          workspace.chats.flatMap((chat) =>
            chat.sharedFrom === undefined
              ? []
              : [cloudChatLocalId(chat.externalId)],
          ),
        ),
      ]),
      v2ChatIds: new Set(
        [
          ...Object.entries(protocolVersionByChat).flatMap(
            ([chatId, version]) => (version === 2 ? [chatId] : []),
          ),
          ...Object.keys(bootstrap?.v2ChatsByExternalId ?? {}).map(
            cloudChatLocalId,
          ),
          ...listedV2,
        ].filter((chatId) => !refusedListedV2.has(chatId)),
      ),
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
    refusedListedV2,
    discoveringChatIds,
  ]);
  const boundChatIds = boundSets?.bound ?? null;
  const discoveryOnlyChatIds = boundSets?.discoveryOnly;
  // Queued messages over the web core with the flag on (CAN-6092): read when
  // a command starts, so one route serves every binding.
  const webCoreQueue = useMemo(
    () =>
      webCoreQueueRoute((externalChatId) => {
        const connection = webCoreRef.current;
        const target =
          connection === null
            ? null
            : webCoreChatTarget(
                shellStateRef.current,
                cloudChatLocalId(externalChatId),
              );
        return connection === null || target === null
          ? null
          : { ...target, connection };
      }),
    [],
  );
  const recordDiscoveredV2 = useCallback((chatId: string): void => {
    setProtocolVersionByChat((current) =>
      current[chatId] === 2 ? current : { ...current, [chatId]: 2 },
    );
  }, []);
  // A parked chat's subagent count badge (CAN-4050): Core's report, read
  // once per task change.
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
  // A chat losing its binding mid-turn would keep its live marks: nothing
  // settles them now. Its task marks its worktree instead.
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
            streamingActivity.bootstrapActiveChatIds,
            threadRunningChatIds,
          ),
          ...streamingActivity.optimisticPendingChatIds,
        ],
        [...streamingActivity.liveMessages.values()],
        streamingActivity.compactingChatIds,
        continuingChatIds,
        badgeCounts,
      ),
      completedCommandIds,
      failedCommandErrors: {
        ...baseShellState.failedCommandErrors,
        ...failedCommandErrors,
      },
      // Seeded from the last recorded PRs until a refresh answers (REG-3026).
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
    // Holds overlay the finished projection, so every queued row a host
    // renders carries the same block its force command enforces.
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

  // Keyed on the BOOTSTRAP generation, not on any projected state: a rebuild
  // kills every live SSE stream and mints a fresh per-client chat store, so it
  // must happen only on a genuine refetch — never on a resolved command and
  // never on a create patch. The client is handed a LIVE VIEW of the projection
  // instead of a snapshot, so a patched-in chat still routes its stream frames
  // onto the right workspace/worktree.
  /**
   * Bump the bootstrap nonce and hold sends until the rebuild settles.
   *
   * Creates no longer come through here (REG-2798). `portal.workspace.create`,
   * `portal.worktree.create` and `portal.chat.create_tab` patch the projection
   * in place, so the created entity is visible immediately and the client — with
   * its open streams and its per-client chat store — survives; the New Task
   * first reply therefore streams live instead of waiting for a later bootstrap
   * to carry it, which retires the REG-2785 residual documented here before.
   *
   * What is left is genuine refetches: the shell's post-create `scope:overview`
   * refresh, the explicit `reload()`, and the bootstrap-error retry. Those still
   * rebuild, so the gate still matters — a send now waits out the ONE refetch
   * that may be in flight rather than racing a second, unrequested one. The turn
   * is never lost either way: Core persists it and the next bootstrap carries
   * it (the backstop pinned in `use-cloud-workspaces.test.tsx`).
   *
   * `reconnect` marks a web core reconnect's re-read, whose fan-out reads only
   * the open chats unless another request is folded in (CAN-6278).
   */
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
  // A chat the listing named v2 is v1 after all (CAN-6744): stop treating it
  // as v2 and read it again, discovering it, so its v1 transcript loads.
  const recordRefusedListedV2 = useCallback(
    (chatId: string): void => {
      setRefusedListedV2((current) =>
        current.has(chatId) ? current : new Set([...current, chatId]),
      );
      setProtocolVersionByChat((current) =>
        current[chatId] === 1 ? current : { ...current, [chatId]: 1 },
      );
      requestReload();
    },
    [requestReload],
  );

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
  /**
   * Re-read a project's sidebar groups after a change the server made to
   * their membership on its own (REG-3022): a repository worktree's first
   * chat created into a group (its create answers no groups), or a closed
   * tab whose row lost its member chat. Applied through the same revision
   * guard as any confirmed group state, after the row and chat patches it
   * resolves against, and announced to other tabs. A failed read changes
   * nothing: the next bootstrap reads the groups anyway.
   */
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
      } catch {
        // Best effort; see above.
      }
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
  // A chat created elsewhere (another tab or device, the API, an agent
  // action) reaches this page only through the owner's `cloud.workspace`
  // signal. One subscription per page; a burst of chats it does not hold
  // costs one reload, and its own creates, already patched in, cost none.
  // The stream opens only once the first load has settled and the browser is
  // idle, so it never holds a connection the bootstrap and its transcript
  // fan-out need, and resumes from the position that bootstrap was listed
  // at, so a chat created meanwhile is replayed to it rather than missed. A
  // stream that had to be reopened with no position to replay from asks for
  // one reload, since it cannot say what it missed.
  // The stream may open for the identity whose bootstrap has settled, once
  // the browser is idle. An identity change closes the open stream at once,
  // and the next one waits for the new identity's bootstrap. Waiting for idle
  // inside the effect keeps the open from rerendering the page.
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
  // Refused for good, the rows came from the route, and so do their changes
  // (CAN-6859); each snapshot renders again, so this follows the refusal.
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
      // With the web-core flag on, the same signals come over its connection
      // (CAN-6113); otherwise over the stream route.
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
      // No stream, nothing to hear: a closed stream never settles alerts.
      if (openStreamIdentity === null) return (): void => undefined;
      chatAttentionListeners.add(listener);
      return (): void => {
        chatAttentionListeners.delete(listener);
      };
    },
    [chatAttentionListeners, openStreamIdentity],
  );

  /**
   * Put a held catalog under the rows on screen, or withdraw the one there
   * (`null`). Every chat carries its own copy, which the picker and the send
   * path read, so the copies and the policy pin move together.
   */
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
      // No projection yet means the bootstrap is still out. Its stage-one
      // publish builds from the held catalog and sets both refs below itself,
      // so they are left alone here.
      if (!patched) return;
      projectedCatalogDataRef.current = catalogData;
      policyFallbackModelRef.current =
        catalogData === null ? undefined : policyFallbackModelIdOf(catalogData);
    },
    [catalogChatSources, patchShellState],
  );

  // The selected target moved to another owner: refetch the catalog alone
  // (CAN-3464) and swap it under the rows already on screen. This is NOT a
  // bootstrap — the workspace list, the retained lookup and every transcript
  // are unchanged by a selection, and CAN-2837 forbids refetching them for one
  // (archiving the open task moves the selection while its DELETE is in
  // flight).
  useEffect(() => {
    if (!enabled) return;
    if (catalogScopeMatches) {
      // The selection came back to the owner whose catalog is still held,
      // before a refetch for another owner landed: put it back.
      projectModelCatalog(modelCatalogDataRef.current);
      return;
    }
    // The catalog on screen belongs to the previous owner: withdraw it now
    // rather than leave it usable until the answer.
    projectModelCatalog(null);
    // A bootstrap already out for this owner brings its catalog with it. If
    // it fails it reports that itself, and its retry fetches the catalog.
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
        // `cancelled` flips in this effect's cleanup, which runs after the
        // commit that changed the owner. An answer landing in between is
        // applied for that one tick; the next run of this effect finds the
        // scope does not match, withdraws it and refetches.
        if (cancelled) return;
        modelCatalogDataRef.current = catalogData;
        setModelCatalogData(catalogData);
        projectModelCatalog(catalogData);
      },
      () => {
        // The bootstrap fetches this owner's catalog too and reports its own
        // failure, so a failed refetch falls back to it rather than leaving
        // the picker empty with nothing to retry.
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

  /**
   * Forget what the hook holds for chats that just left the projection: the
   * pending background title refresh (its result has no row to land on), the
   * open SSE stream (its frames have no row to route onto — the refetch that
   * used to follow an archive settled it implicitly), the sidebar's streaming
   * overlay for it, and the cross-tab lease. The lease is normally released by
   * the turn's terminal frame, but detaching the stream means that frame never
   * arrives here, so its refresh interval would otherwise keep re-leasing a
   * chat nobody on this page can see for the life of the page.
   *
   * The follow-up queue is disarmed the same way: the terminal-status request
   * that decides whether the queue may drain is aborted, and a drain parked
   * for the next send callback is dropped, so neither can start a turn in a
   * chat that has left the page. What was taken is returned so a failed
   * archive can hand it back (`restoreRetiredChats`).
   */
  const retireChats = useCallback(
    (chatIds: readonly string[]): RetiredChat[] => {
      const openStreams = clientRef.current?.exportStreamCursors();
      return chatIds.map((chatId) => {
        const drainParked = pendingQueueDrainsRef.current.delete(chatId);
        const statusRequest = terminalStatusRequestsRef.current.get(chatId);
        const expectedTitle = pendingTitleUpgradesRef.current.get(chatId);
        const retired: RetiredChat = {
          chatId,
          ...(openStreams?.has(chatId)
            ? { stream: { cursor: openStreams.get(chatId) } }
            : {}),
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
        clientRef.current?.detachStream(chatId);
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

  /**
   * Undo `retireChats` for an archive the server refused, then request the
   * authoritative refetch that brings the rows back. The detached streams'
   * cursors go back into the carry-over the rollback rebuild resumes from —
   * the rebuild's own export no longer lists them — and a drain that was
   * armed is re-parked so the send callback the rebuild installs runs it once
   * the rows are back. Only a drain that was already armed is re-parked: a
   * follow-up queued behind a turn still running is released by that turn's
   * terminal frame, which the resumed stream delivers.
   *
   * The pending title upgrade is handed back the same way. A collector that
   * was waiting for its turn to end restarts from that turn's terminal frame;
   * one that was already reading is restarted here — but only once the
   * rollback has put the row back, because it reads the title off that row
   * and would otherwise take the row's absence for a rename and stop. If the
   * rollback snapshot already carries the generated title, the restarted
   * collector finds the row past its expected title and stops on its own.
   *
   * A send whose POST was accepted while the chat was out started a turn
   * newer than any stream the archive detached, and nothing has attached to
   * it yet. Its cursor goes into the same carry-over, so the rollback rebuild
   * resumes that turn too (`retiredSendCursorsRef`).
   */
  const restoreRetiredChats = useCallback(
    (retired: readonly RetiredChat[]): void => {
      const cursors = new Map(streamCursorsRef.current);
      const collecting: string[] = [];
      for (const chat of retired) {
        if (chat.stream !== undefined) {
          cursors.set(chat.chatId, chat.stream.cursor);
        }
        if (retiredSendCursorsRef.current.has(chat.chatId)) {
          cursors.set(
            chat.chatId,
            retiredSendCursorsRef.current.get(chat.chatId),
          );
          retiredSendCursorsRef.current.delete(chat.chatId);
        }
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
      streamCursorsRef.current = cursors;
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

  /**
   * Settle chats whose archive the server confirmed. `retireChats` only
   * DETACHED their streams — closing the EventSource but keeping each chat's
   * open turn and resume cursor so a refused archive could pick the turn back
   * up. Now nothing will: the frame that settles the turn can no longer arrive
   * here, and a later bootstrap that lists the chat again (restored elsewhere,
   * once the tombstone has been pruned) would find `isTurnActive` stuck on and
   * queue every new message behind a turn that ended while the chat was
   * archived. Reset the turn and cursor outright — without a terminal
   * callback, since no turn finished from this page's point of view. A send
   * accepted while the chat was out is forgotten the same way: the chat is
   * gone, so its continuation has nothing to open (a send still out sees the
   * retirement generation move and finds no row).
   */
  const settleRetiredChats = useCallback(
    (retired: readonly RetiredChat[]): void => {
      for (const chat of retired) {
        clientRef.current?.resetStream(chat.chatId);
        retiredSendCursorsRef.current.delete(chat.chatId);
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

  /** Let go of a confirmed archive no create on the wire can answer into. */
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

  /**
   * Record a chat create going on the wire, for an archive issued before it
   * answers (`ActiveArchive`). Held until the answer has been adopted — not
   * merely received — so the archive is still on record when the adoption
   * looks for it; the adoption is handed the returned create.
   *
   * An archive the server already confirmed does not take a create issued
   * after it: the server refuses that create itself, or the task was restored.
   */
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

  /**
   * Retire a just-created chat into the archive its create overlapped, if
   * one is on record (`ActiveArchive`), and return that archive. A pending
   * archive settles it with the chats it retired itself, and its rows are
   * patched out again in case anything put them back; a confirmed one settles
   * it now and leaves the projection to the bootstraps since, which may carry
   * the task restored. Nothing else about the chat is kept: it is not
   * projected, records no overlay a bootstrap could replay, and opens no
   * stream.
   */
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

  /**
   * Archive optimistically: patch the rows out of the projection, THEN issue
   * the DELETE. Awaiting the DELETE and refetching used to be what removed the
   * rows, which kept them on screen for the whole round trip plus a bootstrap.
   *
   * With retention enabled, success refreshes sidebar counts. Otherwise the
   * patch is the truth until the next genuine
   * bootstrap, which filters `archivedAt: null` server-side and so agrees with
   * it. A failed DELETE rolls back through an authoritative refetch (the server
   * still lists the rows, so they come back) and rethrows for the caller to
   * surface. With no projection to patch yet (bootstrap in flight or failed) a
   * refetch after the DELETE is the only way the rows can go, so it runs then.
   *
   * The patch alone cannot survive a bootstrap that was already in flight: its
   * response read the rows before the DELETE and would put them straight back
   * (CAN-2837). The archive is therefore also recorded as a tombstone in the
   * confirmed-mutation log the bootstrap replays over every snapshot — see
   * `ArchiveTombstone` for its lifecycle.
   *
   * Nor can it see a chat whose create is still on the wire: that answer
   * lands after the rows were retired, so the archive stays on record for
   * `adoptCreatedChat` to retire it into (CAN-2849) — see `ActiveArchive`.
   *
   * A repository worktree's archive (REG-3022 C7) is a server job: its
   * request may be a POST (a blocked archive's choice, a cancelled setup),
   * and `settle` waits the job out from the answer. A `settle` that throws
   * (the archive blocked, or stopped) is a refusal like a failed request:
   * the rows come back. A blocked archive's choice arrives already answered
   * (`request.answered`): it was sent before any row left, so a refused one
   * never moves the selection (R90).
   */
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
        // The answer's Retry-After paces the first read of the job. A
        // choice the server already answered is not sent again.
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
        // Refused: a create still out may land its chat after all, and does
        // so like any other. Chats it already landed are handed back with the
        // rest; the rollback refetch brings their rows.
        if (activeArchivesRef.current.get(key) === archive)
          activeArchivesRef.current.delete(key);
        confirmedShellEntityMutationsRef.current.delete(key);
        // After the rollback refetch is requested, so a create waiting on this
        // answer can wait that refetch out too.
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

  /**
   * The settings dialog's workspace delete. It travels on the TYPED client
   * (`remoteControlClient.command('workspace.delete')`), not the shell's command bus,
   * so the cloud child dispatches back into the hook through this delegate.
   * The dialog awaits it and shows a rejection itself, so a failed DELETE is
   * rethrown rather than reported through the send-error banner.
   */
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
        // A repository project waits on its live worktrees (REG-3022): the
        // project notice lists them and leads to each one's archive.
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
        } catch {
          // The server DELETE succeeded. Local storage failure must not turn
          // it into a failed mutation or skip confirmed-overlay cleanup.
        }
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
      // A repository worktree (REG-3022 C7) answers to its own lifecycle:
      // its archive saves its changes first, as a server job.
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
        } catch {
          // The server DELETE succeeded; still retire its confirmed overlay.
        }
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
        // Every listed project of the caller's takes part, as the route moves
        // them all; a shared project's row has no project id to send.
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

  // Stage one, not the full bootstrap: the client must exist in the same
  // commit as the chrome it serves, or the composer we just put on screen
  // would dispatch into a null cloud child for the length of the fan-out —
  // and the composite would be rebuilt underneath the shell when it arrived.
  const bootstrapReady = bootstrapShell !== null;
  /**
   * Queue a chat's sends and model changes in invocation order. Operations for
   * different chats stay parallel.
   */
  const chainChatOperation = useCallback(
    <T>(chatId: string, run: () => Promise<T>): Promise<T> => {
      // A chat keeps its binding for the whole operation, its saves before
      // the send included (CAN-6092).
      const release = holdBinding(chatId);
      return chainPerChat(chatOperationsRef.current, chatId, run).finally(
        release,
      );
    },
    [holdBinding],
  );

  /**
   * Record the harness a turn actually ran on, reported by core's terminal
   * frame, and reconcile the model shown for the next turn without waiting
   * for a bootstrap reload.
   *
   * A pick on the SAME harness remains selected and visible: it is a deliberate
   * choice for the next turn, and core resumes the same runtime across a model
   * change.
   * A pick on the other harness is dropped, because until this frame arrived
   * nothing knew which harness to disable, so the user could choose one the
   * conversation cannot move to. The send path reads this ref before the
   * projected model, so leaving it would transmit that choice.
   */
  const recordAnsweredModel = useCallback(
    (chatId: string, modelDefinitionId: string): void => {
      // Queued, not immediate: `set_model` PATCHes through this same chain and
      // writes the chosen model back on success, so a reconciliation applied
      // outside it would be silently undone by a request still in flight. The
      // rebuild gate comes first so an older bootstrap cannot overwrite the
      // terminal harness after this patch lands.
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
          } catch {
            // The answer still projects without a lock. The next bootstrap
            // retries this owned-chat metadata read.
          }
        }
        const rememberedModelDefinitionId = modelByChatRef.current.get(chatId);
        // A full-page load rebuilds the picker from the durable chat row but
        // intentionally starts the optimistic ref empty. A terminal frame
        // replayed by the reattached stream must treat that projected model as
        // the pending next-turn choice, just as an in-process setter would.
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
          // The choice was persisted before the terminal frame revealed the
          // running harness, or was removed from the picker while the turn was
          // running. Repair both the live override and the durable row;
          // otherwise a transcript-less reload can resurrect the rejected
          // model and send it back to a process that cannot resume with it.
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
          if (isGuest) return;
          const connection = webCoreUnlessRefused(webCoreRef.current);
          const target = webCoreChatTarget(shellStateRef.current, chatId);
          // `chat.set_model` takes no null model: clearing stays on the PATCH.
          const updated: CloudChatModelAnswer | null =
            answeredIsSelectable && connection !== null && target !== null
              ? await setChatModelOverWebCore(
                  connection,
                  target,
                  modelDefinitionId,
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
    [awaitRebuild, chainChatOperation, isGuest, patchShellState],
  );

  // Usage has no durable row to PATCH, so it patches the projection directly;
  // the mutation is also recorded so a bootstrap that read the transcript
  // before this turn finished replays it instead of reverting the meter.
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
  // Each answer's model and usage once, from REST's message.finish or the
  // chat's web core thread, and the thread's compactions (CAN-6509).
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

  // REG-2981. `undefined` authorizes the legacy v1 loader, so it is returned
  // ONLY when this chat is definitively not v2. A v2-capable resource that is
  // still discovering its binding, or was replaced mid-load, returns `null`
  // instead: falling through would parse the opaque v2 cursor as a number
  // (`Invalid history cursor`) or hydrate the timestamp-ordered v1 projection.
  const loadConversationHistory = useCallback(async (chatId: string) => {
    const bound = boundConversationsRef.current.get(chatId);
    if (bound === undefined) return undefined;
    if (bound.view.binding == null) return null;
    if (bound.view.binding.protocolVersion !== 2) return undefined;
    await bound.resource.loadOlder();
    const current = boundConversationsRef.current.get(chatId);
    if (current?.resource !== bound.resource) {
      return null;
    }
    const view = current.resource.getSnapshot();
    const binding = view.binding;
    if (binding == null) return null;
    if (binding.protocolVersion !== 2) return undefined;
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
  }, []);

  /**
   * The typed client's `worktree.create` (REG-3022), answered by the same
   * command the shell's New Task sends, so the two cannot drift: a Cowork
   * task, or a repository worktree with its refusals. A create still
   * finishing its first chat reports `pending`; the row it made is on screen.
   */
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
  /**
   * The typed client's `worktree.update`: a repository worktree's label,
   * visibility or tracked base branch, or a Cowork task's rename (its hide is
   * still refused), through the same command the shell sends.
   */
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
        ? // Both delegates transitively reach `rebuildGateRef` through
          // `requestReload`, which the ref rule reads as a render-time ref
          // access. They are async and only ever run from a dispatched command,
          // long after this render committed.

          createCloudCanopyClient({
            feedbackReportsSupported: !isGuest && accountKey !== undefined,
            marketplaceSourcesSupported: !isGuest && accountKey !== undefined,
            marketplaceSourceAddContext: {
              isCurrent: () =>
                sourceAddIdentityRef.current === modelLibraryIdentity,
              canCleanup: () =>
                !isGuest &&
                accountKey !== undefined &&
                sourceAddIdentityRef.current === modelLibraryIdentity,
            },
            billingFeePercent,
            ...(isGuest || accountKey === undefined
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
            onTurnModel: recordAnsweredModel,
            onTurnUsage: recordTurnUsage,
            onContextCompacted: recordCompactedContext,
            onStreamingStatus: setChatStreamingStatus,
            onTurnAnswered: handleTurnAnswered,
            onWorkspaceFilesChange: publishCloudWorkspaceFilesMutation,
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
            // A reload lists a repository worktree's roots before chat-page
            // opens the connection: they wait for it to be online or ended.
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
    // All delegates are stable. The client reads shell state and the model
    // catalog through refs, so replacing it on each refresh would discard
    // file-root pins and provider-bound viewer sessions without making those
    // reads any fresher.
    [
      bootstrapReady,
      accountKey,
      modelLibraryIdentity,
      isGuest,
      billingFeePercent,
      organizationOperationsEligible,
      terminalRuntime,
      awaitWebCore,
      trashEnabled,
      recordAnsweredModel,
      recordTurnUsage,
      recordCompactedContext,
      loadConversationHistory,
      setChatStreamingStatus,
      handleTurnAnswered,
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
      // A chat keeps its binding while it discovers and restores its
      // persisted outbox ('discovering', 'opening') or a delivery is
      // unsettled: unbinding would cancel its retry (CAN-6092).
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
        // A v2 chat streams through this binding alone. A new task attaches
        // the legacy stream before discovery can name its protocol; left open,
        // that stream projects every live text and tool frame a second time.
        clientRef.current?.detachStream(chatId);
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
        // A replaced binding reports lost holds while the old entry is still
        // current, so the notice targets this chat; a resource swap alone
        // stays silent like a chat switch.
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
          // Queue commands act on the resource's latest delivery state, not on
          // the last rendered view, while it still has the same binding.
          const latest = resource.getSnapshot();
          return sameConversationBinding(latest, knownView)
            ? latest
            : knownView;
        };
        const getExecutionState = () => executionStateOfView(getView());
        const interrupt = createConversationV2ExecutionInterrupt({
          getState: getExecutionState,
          postInterrupt: (externalChatId, sourceKey) => {
            // With canopy-web-core-client on, Stop goes over the web core
            // (CAN-6092); the source key is its turn id.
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
          // An uncertain delivery may have been accepted, so the continuation
          // keeps reconciling. A terminal failure's row keeps the prompt and
          // its retry, so it alone takes the request over.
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
          // The composer takes the draft back below (CAN-6401); a composer
          // that moved on leaves the row failed, and the notice holds either way.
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
      const projectedMessages = view.transcript.flatMap((row) => row.projected);
      patchShellState((state) => {
        const queued = patchShellStateWithQueuedMessages(
          state,
          chatId,
          queuedMessages,
        );
        return {
          ...queued,
          chatMessages: [
            ...queued.chatMessages.filter(
              (message) => message.localChatId !== chatId,
            ),
            ...projectedMessages,
          ],
        };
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
      streamIdentity,
      patchShellState,
      showCreditRecovery,
      v2FailureTracker,
    ],
  );

  /**
   * Claim a response's capability-state version as the newest applied for the
   * chat. Equal versions are safe to reapply; lower or missing versions cannot
   * replace a newer committed state already shown by this client.
   */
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
      // This POST receipt is authoritative before the transcript catches up.
      // A local queued/optimistic row alone never reaches this boundary.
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
      // What a turn pruned is only applied with the capability state it came
      // with, so a stale response never names a prune the chat no longer has.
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
    },
    [],
  );

  // A chat still unnamed when its answer lands waits for Core's title.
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
  // With the flag on, a turn the chat's web core thread saw end runs what
  // REST's finish and terminal frames run, once per turn (CAN-6509).
  const handleWebCoreTurnSettled = useCallback(
    (chatId: string, turn: CloudChatSettledTurn): void => {
      // The Files refresh REST's finish frame runs (CAN-6093), on every report:
      // it is idempotent, and a turn REST still holds may never get the frame.
      clientRef.current?.refreshChatFiles(chatId);
      const restHoldsTurn = clientRef.current?.isTurnActive(chatId) === true;
      if (!turnEndGate.webCore(chatId, turn.turnId, restHoldsTurn)) return;
      const workspaceLocalId = shellStateRef.current?.chatSummaries.find(
        (candidate) => candidate.chatId === chatId,
      )?.workspaceLocalId;
      if (workspaceLocalId !== undefined)
        publishCloudWorkspaceFilesMutation(workspaceLocalId);
      handleTurnAnswered();
      seedTitleUpgrade(chatId);
      runTurnTerminal(chatId);
    },
    [handleTurnAnswered, runTurnTerminal, seedTitleUpgrade, turnEndGate],
  );
  const observeConversationSideEffect = useCallback(
    (chatId: string, effect: ConversationHostSideEffect): void => {
      // Questions and approvals open and settle live, not at the next poll.
      cloudInteractionStore.onStreamEvent(chatId, effect.event, effect.payload);
      if (readWireTaskId(effect.payload) !== undefined) return;
      const summary = shellStateRef.current?.chatSummaries.find(
        (candidate) => candidate.chatId === chatId,
      );
      if (
        summary?.workspaceLocalId !== undefined &&
        (effect.event === 'artifact.created' ||
          effect.event === 'message.finish')
      ) {
        publishCloudWorkspaceFilesMutation(summary.workspaceLocalId);
      }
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
          // The conversation projects this one beside its reply (CAN-5280).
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
      if (
        summary?.workspaceLocalId !== undefined &&
        (effect.payload.kind === 'file-change' ||
          effect.payload.kind === 'fileChange')
      ) {
        publishCloudWorkspaceFilesMutation(summary.workspaceLocalId);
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

        const hasBootstrapActivity = current.bootstrapActiveChatIds.includes(
          event.chatId,
        );
        const hasOptimisticActivity = current.optimisticPendingChatIds.includes(
          event.chatId,
        );
        if (
          !current.liveMessages.has(messageKey) &&
          !hasBootstrapActivity &&
          !hasOptimisticActivity
        ) {
          return current;
        }

        const liveMessages = new Map(current.liveMessages);
        liveMessages.delete(messageKey);
        return {
          bootstrapActiveChatIds: hasBootstrapActivity
            ? current.bootstrapActiveChatIds.filter(
                (chatId) => chatId !== event.chatId,
              )
            : current.bootstrapActiveChatIds,
          optimisticPendingChatIds: hasOptimisticActivity
            ? current.optimisticPendingChatIds.filter(
                (chatId) => chatId !== event.chatId,
              )
            : current.optimisticPendingChatIds,
          liveMessages,
          compactingChatIds: current.compactingChatIds.filter(
            (chatId) => chatId !== event.chatId,
          ),
        };
      });
    });
  }, [client]);

  // Streams open on the previous client (in-flight turns) must survive a
  // rebuild: capture each stream's resume cursor on cleanup, re-attach on the
  // next client so the turn's remaining frames (incl. message.finish) replay.
  // Entries whose cursor is still `undefined` (stream opened, no SSE id yet)
  // are kept deliberately — dropping them would lose that turn's frames.
  // Known limitation: the replacement client gets a FRESH stream mapper and
  // resumes strictly after the cursor, so deltas the old mapper already
  // consumed are not replayed — a rebuild mid-response can show only that
  // response's tail until the next transcript hydration. Carrying mapper state
  // across clients (or resuming from the turn's `message.start`) is the full
  // fix for that partial-tail limitation. The cloud client separately suppresses
  // a finish-only replay when the bootstrap already contains the same newest
  // assistant text, so a persisted terminal fallback is not duplicated.
  const activeStreamsByChat = bootstrap?.activeStreamsByChat;
  const unknownStreamLivenessByChat = bootstrap?.unknownStreamLivenessByChat;
  useEffect(() => {
    if (!client || !activeStreamsByChat || !unknownStreamLivenessByChat) return;
    const previousStreams = new Map(streamCursorsRef.current);
    for (const [chatId, cursor] of client.exportStreamCursors()) {
      previousStreams.set(chatId, cursor);
    }
    // Only v1 bootstraps report live streams, and a v1 chat is read-only on
    // the web (CAN-7747), so none is resumed from them. If liveness could not
    // be read, preserve the previous attachment; only a definitive terminal
    // answer is authoritative enough to drop it.
    const resumeStreams = new Map<string, string | undefined>();
    for (const [chatId, cursor] of previousStreams) {
      const livenessUnknown =
        unknownStreamLivenessByChat[cloudExternalIdOf(chatId)] === true;
      // A chat known to be v1 keeps no stream, whatever attached it.
      const knownV1 =
        protocolVersionByChatRef.current[chatId] === 1 ||
        protocolVersionByChatRef.current[cloudExternalIdOf(chatId)] === 1;
      if (
        !knownV1 &&
        ((cursor !== undefined && resumeStreams.has(chatId)) || livenessUnknown)
      ) {
        resumeStreams.set(chatId, cursor);
      } else if (!resumeStreams.has(chatId)) {
        const latestMessage = shellStateRef.current?.chatMessages.findLast(
          (message) =>
            message.localChatId === chatId &&
            (message.status === 'complete' || message.status === 'failed'),
        );
        client.settleTerminalStream(
          chatId,
          latestMessage?.status === 'failed' ? 'failed' : 'complete',
        );
      }
    }
    for (const [chatId, cursor] of resumeStreams) {
      queueMicrotask(() => acquireChatLease(chatId));
      client.attachStream(chatId, cursor, { resume: true });
    }
    streamCursorsRef.current = new Map();
  }, [
    acquireChatLease,
    activeStreamsByChat,
    client,
    unknownStreamLivenessByChat,
  ]);

  useEffect(() => {
    if (!client) return;
    return () => {
      // Merged, not replaced: a failed archive puts the cursors of the streams
      // it detached back here for the rebuild its rollback triggers
      // (CAN-2837), and this client no longer holds those streams to export.
      const carried = new Map(streamCursorsRef.current);
      for (const [chatId, cursor] of client.exportStreamCursors()) {
        carried.set(chatId, cursor);
      }
      streamCursorsRef.current = carried;
      client.dispose();
    };
  }, [client]);

  // A refetch rebuilds the cloud client — and `CanopyClientProvider` gives a new
  // client a NEW per-client chat store. A turn posted into that window would
  // land its optimistic echo on the client being torn down and vanish from the
  // UI until the next reload (the message itself is persisted; only the live
  // echo is lost). Sends therefore wait for the rebuild, exactly like stream
  // cursors wait to be re-attached.
  const [fileCacheClient, setFileCacheClient] = useState(client);
  if (fileCacheClient !== client) {
    // Client replacement is a new account/provider lifetime. Reset before
    // rendering its tree so the previous account's rows cannot flash.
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
    // Aborts the first-workspace provision's in-flight request AND its retry
    // backoff, which can otherwise hold for tens of seconds past unmount.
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

  /**
   * Publish (or re-publish) a worktree's file roots into the shell state.
   *
   * The roots are synthesized by the client from the worktree's CURRENT chat
   * ids, and the sandbox root's absolute path comes from the client's own
   * per-worktree cache of observed root listings — so whichever publish
   * completes last is freshest-by-construction, with no generation guards.
   *
   * When `refreshSandboxAbsolutePath` is set (the shell's worktree-scope
   * hydration), one non-waking root listing warms that cache first. That
   * OPTIONAL listing is the only non-fatal leg: a sleeping, unreachable, or
   * timed-out sandbox still publishes fallback roots and completes hydration.
   * Client acquisition and fallback-root publication remain outside the
   * catch, because those failures mean the workspace projection itself is
   * unusable and must reject so New Task can show its Retry state.
   */
  const publishFileRoots = useCallback(
    async (
      workspaceLocalId: string,
      worktreeLocalId: string,
      refreshSandboxAbsolutePath = false,
    ): Promise<void> => {
      // The ref is assigned in one of this hook's own effects, which React
      // runs AFTER child effects — and the activity panel's first scope
      // request fires from a child effect on cold load — so fall back to the
      // client memoized in the same render (same pattern as the send path).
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
          } catch {
            // Task controls never depend on a background sandbox file listing.
          }
        }
      }
      // Listed AFTER any hydration listing settled, so the published roots
      // carry the current file source and freshest observed absolute path.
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
  // Roots published as the one REST root while the connection was still
  // coming up are listed again once it is online, once per connection.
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
      // Different directories may complete out of order within one source.
      // Only a request at least as new as the last accepted root decision
      // may switch sources; a delayed 409 must not undo a newer live read.
      const canSelectSource = (source: 'live' | 'saved'): boolean =>
        epoch?.source === source ||
        // Navigation may observe sleeping while this same epoch is waking.
        // Its successful wake is authoritative; epoch identity still fences
        // an obsolete wake after any intervening live/saved transition.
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
      // Only the workspace's own deliverables folder is the chat's: a
      // repository root's paths sit under its mount (CAN-6093 A2).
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
      // A new request (especially auto-wake) supersedes the directory's
      // generation, but its in-flight saved tree still owns the source until
      // a live response is accepted. Transfer publication to this generation
      // so saved rows remain available while the sandbox request is pending.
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
          // A file-level missing-directory response comes from an awake
          // sandbox. Preserve the breadcrumb, but retire the saved source so
          // the hook can expose directory recovery instead of offline copy.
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
        // A missing binding describes this session, not the worktree's saved
        // files. Sibling chats may already have published durable deliverables.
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
    // Chrome can mount Files before older transcripts arrive. Reconsider the
    // source once hydration completes, without probing or waking any sandbox.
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
        () => {
          // The explorer retains its current root and owns explicit retry.
        },
      );
    }
  }, [
    answeredFileSourceRevision,
    bootstrapSettlementRevision,
    fileRoots,
    publishFileRoots,
  ]);
  // Released once the full refreshed bootstrap generation settles, or the
  // client is attached for the first time. Partial per-chat publishes must not
  // release this operation-level gate while sibling transcripts remain pending.
  useEffect(() => {
    const gate = rebuildGateRef.current;
    if (!gate) return;
    rebuildGateRef.current = null;
    gate.release();
  }, [bootstrapSettlementRevision, client]);

  /**
   * Queue a chat's capability mutation behind the ones already in flight for
   * it and publish the resulting tail on `capabilitySavesRef`, so overlapping
   * saves settle in call order and the next send can wait the chain out.
   */
  const chainCapabilitySave = useCallback(
    <T>(chatId: string, run: () => Promise<T>): Promise<T> => {
      createdCapabilitySelectionsRef.current.delete(chatId);
      return chainPerChat(capabilitySavesRef.current, chatId, run);
    },
    [],
  );

  /**
   * Apply a capabilities PUT response to the chat's summary, unless a newer
   * capability state has already been applied for it — a message POST can
   * commit its promotion while this save is in flight, and that response is
   * then the authoritative one (see `capabilityStateVersionRef`).
   */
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

  /**
   * The chat a worktree-addressed send belongs to. The New Task delivery sends
   * no `chatId` — it addresses the worktree the shell just created — so resolve
   * that worktree's active chat here. Falling back to the worktree id (the old
   * behavior) files the optimistic echo and every streamed frame under an id no
   * tab renders, which is why the first reply used to surface only once a later
   * bootstrap carried it in `chatMessages`.
   */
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

  /**
   * Project a just-created chat and open its stream, both against the LIVE
   * client: the task/tab is visible without a refetch, and the first turn's
   * frames have somewhere to land before the shell has rendered the new tab.
   * The patch lands on the ref synchronously, so the stream the next line
   * attaches already routes onto the created worktree.
   *
   * A chat whose `create` overlapped an archive of its task or project is
   * retired into that archive instead, and reported as `'archived'`
   * (CAN-2849, `ActiveArchive`).
   */
  const adoptCreatedChat = useCallback(
    (
      workspaceExternalId: string,
      created: unknown,
      create: ChatCreate,
      attachStream = true,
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
        // Unprojectable response, or nothing to project into: fall back to the
        // refetch so the chat still appears, just not incrementally.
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
      const client = clientRef.current;
      if (attachStream && client)
        attachAdoptedChatStream(
          created,
          cloudChatLocalId(chat.externalId),
          (chatId) => client.attachStream(chatId),
        );
      // A v1 answer is read-only (CAN-7747): name it so, and let the page's
      // own load path read its transcript.
      if (isRecord(created) && created.protocolVersion === 1) {
        const chatId = cloudChatLocalId(chat.externalId);
        setProtocolVersionByChat((current) => ({ ...current, [chatId]: 1 }));
        requestReload();
      }
      return { kind: 'adopted' };
    },
    [patchShellState, requestReload, retireIntoArchive],
  );

  /**
   * `adoptCreatedChat`, answered only once the answer is final. A chat retired
   * into an archive whose DELETE is still out is archived only if that DELETE
   * is confirmed; a refused one hands the chat back through the rollback
   * refetch, which this waits out so the caller can land on what it created.
   * The archive never waits on the create, so the two cannot deadlock.
   */
  const settleCreatedChat = useCallback(
    async (
      workspaceExternalId: string,
      created: unknown,
      create: ChatCreate,
      attachStream = true,
    ): Promise<'adopted' | 'archived'> => {
      const adoption = adoptCreatedChat(
        workspaceExternalId,
        created,
        create,
        attachStream,
      );
      // Adopted either way: the archive no longer has to hold on for it.
      create.release();
      if (adoption.kind === 'adopted') return 'adopted';
      if ((await adoption.outcome) === 'confirmed') return 'archived';
      await awaitRebuild();
      return 'adopted';
    },
    [adoptCreatedChat, awaitRebuild],
  );

  // Repository worktree creates the server answered as still working (202,
  // REG-3022), keyed by the worktree's row id; see `followWorktreeCreation`.
  const pendingWorktreeCreationsRef = useRef(
    new Map<string, PendingWorktreeCreation>(),
  );
  // The worktree a New Task claimed, by the first chat it claimed: the shell
  // holds its chat id across a submission's retries, so a retry re-sends the
  // same worktree id and the server resumes that create instead of starting
  // another. Keep the mapping for this page: a lost answer can be retried
  // even after a listing adopted the chat.
  const worktreeClaimsByChatRef = useRef(new Map<string, string>());
  // The request id of the first message a New Task create carries, by its
  // chat claim, so a retry sends the very same create (REG-3094).
  const firstMessageRequestIdsRef = useRef(new Map<string, string>());
  // Only unconfirmed creates retain their executable request, in page memory.
  const unconfirmedWorktreeRequestsRef = useRef(
    new Map<string, { intent: string; body: string }>(),
  );
  // New Task creates whose request is still in flight (REG-3094), by row id:
  // a send to the row, or a Stop, waits for the answer first.
  const worktreeCreatesInFlightRef = useRef(new Map<string, Promise<void>>());
  // Revisions of rows shown before the server answered: rising, and below
  // every server revision (which start at 0).
  const unansweredWorktreeRevisionRef = useRef(Number.MIN_SAFE_INTEGER);
  // The text of a first message the server holds, by its chat, while this
  // page shows it: the server clears it once sent (REG-3094).
  const heldFirstMessageTextsRef = useRef(new Map<string, string>());
  /**
   * The user turn of a first message the server just sent into a chat this
   * page adopts (REG-3094): the chat's stream brings only the reply, so it
   * is put in the transcript as a send's own echo would be. Before the
   * stream attaches, so it comes first.
   */
  const echoSentFirstMessage = useCallback(
    (
      workspaceExternalId: string,
      worktree: CloudWorktreeSummaryDto | null,
    ): void => {
      const message = worktree?.firstMessage;
      if (worktree == null || message == null || message.status !== 'sent')
        return;
      const chatId = cloudChatLocalId(message.chatId);
      if (creditRecoveryChatIdRef.current === chatId) {
        dismissCreditRecovery();
        setSendError((current) =>
          current === INSUFFICIENT_CREDITS_MESSAGE ? null : current,
        );
      }
      const text = heldFirstMessageTextsRef.current.get(message.chatId);
      if (text === undefined) return;
      heldFirstMessageTextsRef.current.delete(message.chatId);
      // A transcript the listing already read has the turn from Core.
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
          // Core's own id, when known, so the transcript's later read of
          // the same turn replaces this echo instead of adding a second one.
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
    [dismissCreditRecovery],
  );

  /**
   * Where a worktree create stands on the server, or null when the server
   * holds no such worktree; undefined means the read failed (REG-3094).
   */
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

  const reportHeldFirstMessageCreditRefusal = useCallback(
    (worktreeExternalId: string, chatExternalId: string): void => {
      setSendError(INSUFFICIENT_CREDITS_MESSAGE);
      showCreditRecovery(cloudChatLocalId(chatExternalId), 'chat', 'create');
      patchShellState((state) => ({
        ...state,
        worktrees: state.worktrees.map((row) =>
          row.localId !== cloudWorktreeLocalId(worktreeExternalId) ||
          row.cloudFirstMessage == null
            ? row
            : {
                ...row,
                cloudFirstMessage: {
                  ...row.cloudFirstMessage,
                  error: {
                    code: INSUFFICIENT_CREDITS_CODE,
                    message: INSUFFICIENT_CREDITS_MESSAGE,
                  },
                },
              },
        ),
      }));
    },
    [patchShellState, showCreditRecovery],
  );

  /**
   * Takes away the row a New Task showed for a create the server refused
   * before holding it (REG-3094). A row the server answered stays.
   */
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

  // Pending creates this page stopped following without a chat (failed, gone
  // or stalled), and READY rows with no chat a read found settled: a later
  // listing that still shows them does not start them again; the user's own
  // retry does.
  const abandonedWorktreeCreationsRef = useRef(new Set<string>());

  /**
   * Finish a repository worktree create that answered before its first chat
   * existed (REG-3022): `202` with `chat: null`, a create another request is
   * already advancing, or one a reload found still pending.
   *
   * Until a server job does it, only `POST /cloud/worktrees/<id>/retry` moves
   * a pending create on (D10, R42), so the follow asks for it, with no body
   * (the stored request, first chat id and defaults are the server's): after
   * the answer's `Retry-After` (2 s by default), then backing off to a 15 s
   * cap, for at most `WORKTREE_CREATION_FOLLOW_LIMIT_MS`. Work still running,
   * dropped or
   * untyped server failures are tried again; a typed refusal ends it. A
   * reload first reads where the create stands (`GET`, read-only), unless
   * the caller already has.
   *
   * Each answer moves the row on (still being set up, or FAILED) but never
   * shows a READY row before its chat exists, so the shell, which waits for
   * the row to leave `git-pending`, never delivers the first message, and no
   * attachment is read for it, while there is no chat to take them. The first
   * answer that carries the chat adopts it, once, through `settleCreatedChat`;
   * a send waiting on the row then goes to it. That holds even after the
   * shell's own create wait has run out: it keeps the created row and
   * delivers once the row is ready.
   *
   * A failure is reported in product copy on every New Task command waiting
   * on the create (`failedCommandErrors`), else in the send-error banner.
   */
  const followWorktreeCreation = useCallback(
    (input: {
      readonly workspaceExternalId: string;
      readonly worktreeExternalId: string;
      readonly chatExternalId?: string;
      readonly commandId?: string;
      readonly sidebarItemGroupId?: string;
      readonly create?: ChatCreate;
      /** The pending answer's `Retry-After`, when it named one. */
      readonly retryAfterSeconds?: number | null;
      /** Read where the create stands before advancing it (a reload). */
      readonly readFirst?: boolean;
      /** Where the create stands, as the caller just read it. */
      readonly read?: WorktreeCreationAnswer;
      /** The key of the retry that answered pending, if any (CAN-6110). */
      readonly retryKey?: string;
    }): void => {
      const { workspaceExternalId, worktreeExternalId } = input;
      const worktreeLocalId = cloudWorktreeLocalId(worktreeExternalId);
      const workspaceLocalId = cloudWorkspaceLocalId(workspaceExternalId);
      const registry = pendingWorktreeCreationsRef.current;
      const following = registry.get(worktreeLocalId);
      if (following !== undefined) {
        // Already followed: a retry of the same submission waits on it too.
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
      // A send may never ask for it; its failure is reported elsewhere.
      chat.catch(() => undefined);
      const pending: PendingWorktreeCreation = {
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
        // Reported before the row may change below, so the waiting New Task
        // reads the failure first and keeps its draft.
        if (pending.commandIds.size > 0) {
          for (const commandId of pending.commandIds) {
            recordFailedCommand(commandId, message);
          }
        } else {
          setSendError(message);
        }
        finish({ error: new Error(message) });
        // Show the row as it now stands: the READY row last answered (its
        // chat will not come from here), or the server's own, refetched.
        if (reload) requestReload();
        else if (lastWorktree !== null && lastWorktree.state === 'READY') {
          patchWorktreeRow(lastWorktree);
        }
      };
      const apply = async (
        answer: WorktreeCreationAnswer,
      ): Promise<'pending' | 'settled'> => {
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
              // Replace early streamed aliases with Core history, then resume its live tail.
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
          // A chat cannot sit on a row the projection does not carry: an
          // unreadable row is brought in, with its chat, by a refetch.
          if (answer.worktree === null) requestReload();
          if (outcome === 'archived' || chatId === null) {
            finish({ error: new Error(CLOUD_TASK_PROJECT_ARCHIVED) });
            return 'settled';
          }
          armWorktreeUpgrade(chatId);
          if (input.sidebarItemGroupId !== undefined) {
            await refreshCloudGroups(workspaceLocalId);
          }
          finish({ chatId });
          return 'settled';
        }
        if (!answer.pending) {
          // Settled with no chat to adopt. A FAILED row shows its failure
          // (the shell reads it); anything else has nothing to start.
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
        // Still being set up: move the row on. A READY row whose first chat
        // is still to come stays as it was, so nothing is sent into it.
        if (answer.worktree !== null && answer.worktree.state !== 'READY') {
          patchWorktreeRow(answer.worktree);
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
          try {
            const read = readWorktreeCreationAnswer(
              await requestWorktreeRead(
                webCoreUnlessRefused(webCoreRef.current),
                worktreeExternalId,
                controller.signal,
              ),
            );
            if (!isCurrent()) return;
            if (read !== null && (await apply(read)) === 'settled') return;
          } catch (error) {
            if (!isCurrent()) return;
            if (
              error instanceof CloudRequestError &&
              [401, 403, 404].includes(error.status)
            ) {
              // Gone, or not this account's: nothing left to adopt.
              fail(CLOUD_WORKTREE_FIRST_CHAT_UNAVAILABLE_MESSAGE, true);
              return;
            }
            // Unread: advancing it answers where it stands all the same.
          }
        }
        let retryAfterSeconds = input.retryAfterSeconds ?? null;
        // Over the web core every ask is the same keyed retry, resumed while
        // its answer is pending (CAN-6110).
        const retryKey = input.retryKey ?? crypto.randomUUID();
        for (let attempt = 0; ; attempt += 1) {
          const delay = worktreeCreationRetryDelayMs(
            attempt,
            retryAfterSeconds,
          );
          if (!(await waitForDelay(delay, controller.signal))) return;
          if (!isCurrent()) return;
          try {
            const connection = webCoreUnlessRefused(webCoreRef.current);
            const retried =
              connection === null
                ? await fetchJsonAnswer<unknown>(`${worktreePath}/retry`, {
                    method: 'POST',
                    signal: controller.signal,
                  })
                : await requestWorktreeRetry(
                    connection,
                    worktreeExternalId,
                    retryKey,
                    controller.signal,
                  );
            if (!isCurrent()) return;
            const answer = readWorktreeCreationAnswer(retried.body);
            if (answer !== null && (await apply(answer)) === 'settled') return;
            retryAfterSeconds = retried.retryAfterSeconds;
          } catch (error) {
            if (!isCurrent()) return;
            const failure = classifyWorktreeCreationRetryFailure(error);
            if (isInsufficientCreditsRefusal(error)) {
              // The command may already be complete; its error map no
              // longer reaches the held message's recovery surface.
              const chatExternalId =
                input.chatExternalId ?? lastWorktree?.firstMessage?.chatId;
              if (chatExternalId !== undefined) {
                reportHeldFirstMessageCreditRefusal(
                  worktreeExternalId,
                  chatExternalId,
                );
              }
            }
            if (failure.kind === 'terminal') {
              fail(failure.message, failure.reload);
              return;
            }
            retryAfterSeconds = failure.retryAfterSeconds;
          }
          if (Date.now() - startedAt >= WORKTREE_CREATION_FOLLOW_LIMIT_MS) {
            fail(CLOUD_WORKTREE_CREATION_STALLED_MESSAGE);
            return;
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
      reportHeldFirstMessageCreditRefusal,
      trackChatCreate,
    ],
  );

  /**
   * The chat a send addressed to a repository worktree goes to (REG-3022).
   * A row whose create is still finishing its first chat holds the send until
   * that chat is adopted (and rejects it when none will come), so neither the
   * message nor its attachments go anywhere first. A repository row with no
   * chat and nothing pending has nothing to send to (`null`).
   *
   * Answers synchronously whenever nothing is pending: a send claims its
   * per-chat slot before it awaits anything (`chainChatOperation`), and an
   * extra turn of the event loop here would let a later model change for the
   * same chat overtake it.
   */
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
    // A New Task create still in flight: resolve once it is answered, so a
    // model choice made meanwhile reaches the chat it creates.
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
    // Adoption can publish the first chat before create bookkeeping finishes.
    // Keep its operations on the same promise so a later choice or send
    // cannot overtake a model selection made before adoption. Other tabs
    // retain their own chat even while this worktree's first chat settles.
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
    // A provisional id without its own pending create must never reach HTTP.
    if (provisionalWorktreeLocalId !== null) return null;
    // An optimistic sibling keeps its explicit identity before its summary lands.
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

  // The latest follow, for the effect below: it runs once per listing, not
  // whenever a callback the follow closes over is rebuilt.
  const followWorktreeCreationRef = useRef(followWorktreeCreation);
  useEffect(() => {
    followWorktreeCreationRef.current = followWorktreeCreation;
  }, [followWorktreeCreation]);

  // A reload (or another tab) leaves creates this page did not start: the
  // ones this tab recorded as pending, and every repository row the listing
  // still shows being created with no chat yet. Follow them once each. A
  // READY row with no chat may still be finishing its first chat, or may have
  // had every tab closed (D2): it is read (read-only) and followed only while
  // its create is pending; a settled one is left alone from then on.
  useEffect(() => {
    if (!enabled || isGuest || accountBootstrapShell === null) return;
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
        // A first chat whose New Task message the server still holds is
        // followed like one not made yet, until the message is in it (REG-3094).
        const held = holdsFirstMessage(worktree);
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
        // Unread: the next listing reads it again.
        () => undefined,
      );
    }
    return (): void => {
      controller.abort();
    };
  }, [accountKey, accountBootstrapShell, enabled, isGuest]);

  // Follows belong to this page and account: a reload resumes them from
  // storage and the listing, never from a page that is gone.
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

  /**
   * Stop following a create the user cancelled (REG-3022 C7): its setup is
   * retained without a checkpoint, and nothing advances it any more. Sends
   * waiting on it are refused as for a create that will not finish.
   */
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

  // Archive, recovery and setup of repository worktrees (REG-3022 C7).
  const worktreeLifecycleState = useCloudWorktreeLifecycle({
    enabled: enabled && !isGuest,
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
        const priorStreamCursors = new Map(streamCursorsRef.current);
        priorStreamCursors.delete(chatId);
        streamCursorsRef.current = priorStreamCursors;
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
          // An errored binding is rediscovered inside awaitConversationBinding.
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
        // A fork is a new task in the source's project: an archive of that
        // project issued meanwhile retires it instead (CAN-2849). A
        // repository chat's fork stays in the source's worktree (REG-3022),
        // so an archive of that worktree covers it too.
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
          // Unreadable: fail with the claim kept, so a retry finds this fork.
          if (forked === null) throw new Error(CLOUD_FORK_FAILED_MESSAGE);
          forkClaimBySourceRef.current.delete(sourceClaimKey);
          if (
            (await settleCreatedChat(
              cloudExternalIdOf(workspaceLocalId),
              chat,
              create,
              false,
            )) === 'archived'
          ) {
            throw new Error(CLOUD_FORK_FAILED_MESSAGE);
          }
          // A Core branch copies historical messages. The incremental summary
          // patch makes the task visible, while this bootstrap hydrates that
          // copied transcript into the new tab.
          requestReload();
          return {
            workspaceLocalId,
            // A Cowork fork is a task of its own; a repository fork is a tab
            // on its worktree's row.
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

  /**
   * Splices a created project into the projection in place, or refetches when
   * its row could not be read or there is no projection yet, so a project the
   * user just created is never invisible. Shared by Cowork and repository
   * creates; records how the project executes either way. A project whose
   * worktree rows were partly unreadable is projected with the rows that read
   * and then refetched, so the dropped rows are brought in.
   */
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
        // Unprojectable response, or nothing to project into: refetch rather
        // than leave the workspace the user just created invisible.
        requestReload();
        return;
      }
      const revision = shellEntityMutationRevisionRef.current + 1;
      shellEntityMutationRevisionRef.current = revision;
      confirmedShellEntityMutationsRef.current.set(
        `workspace:${read.workspace.externalId}`,
        { revision, kind: 'workspace', workspace: read.workspace },
      );
      // Recorded first, so the refetch is requested after this mutation and
      // is authoritative over it.
      if (read.hasUnreadableWorktrees) requestReload();
    },
    [modelCatalog, patchShellState, recordWorkspaceExecution, requestReload],
  );

  // The pending repository create request (REG-3021) lives in the
  // account-scoped create draft: `readRepositoryCreateClaim` is the one claim
  // in effect (session storage, or what storage could not hold), so a full
  // storage never revives an older request's id in place of a newer one.
  // One request per claimed id: a second submit of the same request while the
  // first is on the wire waits for that answer instead of sending again.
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
      // The hook is inert while cloud is off, and guests never own one. The
      // claim is the account's, so a create needs a signed-in account key.
      if (
        !enabled ||
        isGuest ||
        accountKey === undefined ||
        accountKey.trim() === ''
      ) {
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
      // Claimed BEFORE the request leaves: a lost answer, a reload or a second
      // tab-local submit re-sends this id, and only changed input mints another.
      // A write storage refuses still takes effect for this tab.
      writeRepositoryCreateDraft(userKey, {
        source: addProjectSourceOf(request.repository),
        claim,
      });
      const inFlight = repositoryCreatesRef.current.get(request.externalId);
      if (inFlight !== undefined) return inFlight;
      const run = (async (): Promise<CloudWorkspaceCreateOutcome> => {
        let answer: Awaited<ReturnType<typeof requestCloudRepositoryCreate>>;
        try {
          // Sent once. Busy, rate-limited and unconfirmed answers come back to
          // the user; none is retried here.
          // With canopy-web-core-client on, core.workspace.create under
          // this claim where the connection serves it (CAN-6093).
          answer = await requestCloudRepositoryCreate(
            request,
            provisioningAbortRef.current?.signal,
            webCoreUnlessRefused(webCoreRef.current),
          );
        } catch (error) {
          // Every failure keeps the claim: the same input re-sends this id.
          const outcome = cloudWorkspaceCreateFailureOutcome(
            cloudWorkspaceCreateFailureFromError(error),
          );
          if (outcome.kind === 'failed-with-workspace') {
            // The project exists: refused for work from now on, and its row
            // is brought in so recovery happens on it.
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
        // A 2xx is not READY on its own: 202 (and an unreadable answer) is a
        // project whose setup is still running.
        const outcome = cloudRepositoryCreateAnswerOutcome(
          workspaceId,
          answer.repository,
          answer.retryAfterSeconds,
        );
        if (outcome.kind === 'ready') {
          // Both copies: storage and anything storage could not hold.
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
      isGuest,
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

  /**
   * Core workspace addressed by a `cloud:ws:<external>` id, falling back to the
   * first projected workspace for an untargeted command. Read off the
   * projection, so a workspace created (and patched in) since the last refetch
   * can still host a chat.
   */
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
      // Only the overview request that trails a confirmed archive may be
      // answered from the projection; anything else in between (a send, a
      // create, a rename) means the next overview refresh is a genuine one.
      // Other `portal.state.request` scopes (`worktree`, `files`) are the
      // activity panel re-hydrating after the selection moved off the
      // archived task, and do not stand between the archive and its refresh.
      if (request.type !== 'portal.state.request') {
        disarmReconciledOverview();
      }
      // Keep a saved project choice intact in settings, but only pin it on
      // creation while it is still selectable in the owner's current catalog.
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
        if (isGuest) return {};
        // Same reasoning as the task create below: pin the model the composer
        // displayed, so a persona-default change on Core between catalog load
        // and send cannot move the new tab to a model nobody saw.
        const pinned = implicitModelForWorkspace(workspaceExternalId);
        // A missing key lets Core resolve its default; an explicit undefined
        // would be refused by the route's optionalString parser.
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
      // Tab chats: the payload's chatId addresses the tab, normalized because
      // the shell mints BARE uuids for optimistic tabs; a worktree-addressed
      // command resolves to that worktree's active chat.
      const addressedChatId =
        typeof payload.chatId === 'string'
          ? toCloudChatLocalId(payload.chatId)
          : worktreeLocalId === null
            ? null
            : chatIdForWorktree(worktreeLocalId);
      // Messages and model choices for a repository worktree whose first chat
      // is still being created wait for that chat. A provisional panel id must
      // never become the chat id in an HTTP request.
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
      // No work starts in a project whose execution kind could not be read.
      // Refused before any request with the fixed explanation, so the caller
      // keeps its draft and nothing is sent to another project instead. A
      // repository project executes in its worktrees (REG-3022).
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
      // New task in a repository project makes a NEW worktree (REG-3022): it
      // needs the Cloud Git gate, the deployment's readiness and a READY
      // project setup, and is refused before any request without them.
      // Tabs and messages in existing worktrees never ask.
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
        // An empty repository worktree takes new work (REG-3022): with all its
        // tabs closed it has no chat, so a message sent there first starts one
        // on the worktree, through the same command (and request) "+" uses,
        // and then goes to that chat. The answer names the chat so the
        // composer adopts it as the tab. Never a new worktree, so the creation
        // gates do not apply; a refused start is answered as it came.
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
          const startedChatId = toCloudChatLocalId(crypto.randomUUID());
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
          // The send needs the new chat's conversation binding, which mounts
          // once its summary lands. A binding remounted while discovering
          // closes the wait it had; wait for the one that stays. Anything
          // else (ready, a timeout, an error) goes on to the send, which
          // reports its own failure.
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
          // A chat closed meanwhile (its tab, or any removal) takes no
          // message: sent anyway, it would find the worktree empty again and
          // start another chat. Nothing is awaited between this check and the
          // send resolving its chat, so the send below always addresses the
          // chat started here.
          if (!startedChatOpen()) {
            return commandError(commandId, CONVERSATION_BINDING_CLOSED_MESSAGE);
          }
          const sent = await dispatch({
            type: 'portal.chat.send',
            target,
            payload: { ...payload, chatId: startedChatId },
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
        // Claim the per-chat operation slot before awaiting anything so a
        // later model choice cannot overtake this send.
        return chainChatOperation(chatId, async () => {
          await awaitRebuild();
          const directDispatch = directDispatchPayloadsRef.current.has(payload);
          // Validate before accepting either an immediate send or a queue row.
          // A rejected draft must stay editable instead of blocking queue drain.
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
          // CAN-7747: v1 chats are read-only on the web, so only a v2 binding
          // takes a turn. A chat that is not bound as v2 sends nothing.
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
                // Server timing only; the web core connection carries none.
                { [CLOUD_TURN_REQUEST_ID_HEADER]: submissionTiming.requestId },
              ),
            );
            recordCloudTurnPhase(chatId, 'capabilities_staged');
            // A staging failure REJECTS the send (the throw above propagates):
            // posting anyway would run the user's first turn on the default
            // toolset and silently discard the selections they made.
            if (staged !== null) adoptCapabilitySaveResponse(chatId, staged);
          }
          createdCapabilitySelectionsRef.current.delete(chatId);
          // Then wait out any capability save still in flight for this chat: the
          // picker's Save is fired without the composer awaiting it, and a
          // message that overtakes it would run the turn on the previous bundle.
          await capabilitySavesRef.current.get(chatId);
          // Captured BEFORE the POST: the store's optimistic-echo reconciliation
          // only supersedes bubbles within ~1 s of the confirming message's
          // createdAtMs, and the POST alone can take longer than that.
          const sentAtMs = Date.now();
          // A brand-new task has no `set_model` entry yet, so fall back to the
          // model the New Task flow put on the payload — otherwise its first
          // turn silently runs on core's default instead of the user's pick.
          const payloadModel =
            isRecord(payload) && typeof payload.model === 'string'
              ? payload.model
              : undefined;
          // A full page load reconstructs the selected model from the
          // persisted chat row, while the per-chat refs intentionally start
          // empty. Include that projection before the policy fallback so the
          // next turn keeps the chat's own model choice.
          const projectedSummary = shellStateRef.current?.chatSummaries.find(
            (summary) => summary.chatId === chatId,
          );
          const projectedModel = projectedSummary?.model;
          // The policy fallback is LAST: a member's own pick and the New Task
          // payload or persisted chat model all outrank it, and it is
          // undefined unless the persona default is actually blocked.
          const modelDefinitionId = isGuest
            ? projectedModel
            : (modelByChatRef.current.get(chatId) ??
              payloadModel ??
              projectedModel ??
              policyFallbackModelRef.current);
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
          // A transcript may name a retired model that the picker no longer
          // offers. Omit that historical id so Core resumes its sticky session
          // model; concrete request ids are catalog-validated by the server.
          //
          // A row the owner's model library has locked is omitted the same way.
          // A locked pick never survives its own PATCH, so one here is only an
          // echo of what the chat ran before; the server pins the allowlisted
          // fallback for an absent id and would refuse this one.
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
          // A recipient's turn runs under the owner's settings. The server
          // rejects any model/thinking/fast-mode/attachment override from a
          // non-owner, so send content only for shared-with-me chats.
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
            ...(sharedRecipient ||
            isGuest ||
            requestedModelDefinitionId === undefined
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
        // The Cloud sidebar section's header action. Cloud workspaces are
        // created over REST (the desktop `workspace.create` command clones a
        // git remote — a different operation entirely).
        //
        // A `repository` key selects a repository-backed project (REG-3021),
        // validated here before any request: no first-workspace provision, no
        // Blueprint. An organization owner is checked by the route (REG-3091). Without the key the Cowork
        // create below is exactly what it was.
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
        // Set by the background first-workspace provision only, never by a
        // user-initiated create (which must always produce a NEW workspace).
        // It carries no `externalId`: the uuid claim below is per hook instance
        // and so cannot dedupe a second TAB, whereas the service derives a
        // deterministic id from the account for this path — which is what makes
        // two racing provisions collide on the unique index instead of both
        // succeeding.
        const firstWorkspaceOnly = payload.firstWorkspaceOnly === true;
        // Curated Blueprint seed (CAN-2964). Both fields or neither: the
        // service rejects a half-specified seed rather than silently creating
        // an unseeded workspace the user did not ask for.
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
        // The sidebar context the project is created in (CAN-3458): an
        // organization's external id, or absent for Personal. Part of the
        // claim key, since the server refuses to replay a claim into a
        // different owner.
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
        // Retrying variant: this is the create that provisions a brand-new
        // user's tenancy, so it is exactly the one that can lose the race and
        // come back 503 + `Retry-After`. A retry is idempotent server-side
        // either way — through the uuid claim above for a user-initiated
        // create, and through the account-derived id for the background
        // provision.
        const provisioningSignal = provisioningAbortRef.current?.signal;
        // A user-initiated create is a foreground modal with no progress
        // signal and no cancel, so it fails fast rather than holding the
        // dialog for the background path's full backoff.
        const provisioningCaller = firstWorkspaceOnly
          ? 'background'
          : 'foreground';
        // With canopy-web-core-client on, core.workspace.create under the
        // same claim where the connection serves it (CAN-6093). Its answer
        // names no listing row, so the listing is refetched below.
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
          // A real answer, not a failure: this account has already had its
          // first workspace and archived it, so the service declined to create
          // a replacement. Nothing to project and nothing to refetch.
          //
          // Reported as `result.declined` rather than as a bare success. An
          // undifferentiated success clears the host's provisioning state
          // entirely, which unmounts the composer-first branch — and with it
          // any draft the user already pressed send on during the wait, whose
          // text was cleared from the box on accept. Dropping that message is
          // exactly what this surface promises not to do, so the decline
          // carries its own outcome and the composer stays up to hand the
          // draft back.
          recordCompletedCommand(commandId);
          return {
            commandId,
            queuedWhileReconnecting: false,
            result: { declined: true },
          };
        }
        projectCreatedWorkspace(created);
        recordCompletedCommand(commandId);
        // The id is what lets the host LAND on what it just created, the way
        // `portal.worktree.create` returns `result.id`. Without it a
        // user-initiated create leaves the composer pointed at the previous
        // project, so the new one appears in the sidebar and is targeted by
        // nothing (the shape `SubmitBrowserRemoteControlCommandResponse.result`
        // already documents for this command).
        // Falls back to the claimed id on the unprojectable branch: that path
        // refetches rather than dropping the workspace, so the row does arrive
        // and the host must still be able to land on it. `firstWorkspaceOnly`
        // has neither id, and wants no landing either.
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
        // New Task / sidebar "+" → a fresh task chat in THAT cloud workspace.
        // The shell resolves its create flow by watching the state prop for
        // `result.id`, then delivers the composer's first message via
        // portal.chat.send.
        const workspaceExternalId = workspaceExternalIdFor(workspaceLocalId);
        if (!workspaceExternalId) {
          return commandError(commandId, 'no cloud project');
        }
        const taskWorkspaceLocalId = cloudWorkspaceLocalId(workspaceExternalId);
        const taskRefusal =
          executionRefusal(taskWorkspaceLocalId) ??
          worktreeCreationRefusal(taskWorkspaceLocalId);
        if (taskRefusal !== null) return taskRefusal;
        // The shell mints this per New Task submission and holds it across the
        // submission's retries, so an explicit Retry after an ambiguous
        // failure re-enters the SAME claim: the service answers a colliding
        // externalId from the existing row instead of provisioning a second
        // chat on a second billable Core session. Namespaced through the same
        // round trip `create_tab` uses — the shell mints a BARE uuid, and
        // `cloudExternalIdOf` is what strips a `cloud:` prefix back off if one
        // ever arrives already namespaced.
        const claimedChatId =
          typeof payload.chatId === 'string' && payload.chatId.length > 0
            ? cloudExternalIdOf(toCloudChatLocalId(payload.chatId))
            : undefined;
        const selectedModel =
          typeof payload.model === 'string' ? payload.model : undefined;
        const autoSelected = payload.modelSelectionMode === 'auto';
        // Pin the model the composer DISPLAYED. The catalog default is Core's
        // persona default, but sending nothing would let Core re-resolve it at
        // create time, and a persona change since the catalog load would then
        // run a different model than the picker showed.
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
        // The first chat's capability selections, recorded so its first send
        // does not stage them again: what the chat answered with, else the
        // submitted ones when they are empty and no bundle was built.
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
          // A repository project (REG-3022): New task makes a worktree, and
          // the worktree's create makes its first chat, with the defaults
          // the Cowork chats POST takes beside the worktree's own request.
          const chatClaim =
            claimedChatId !== undefined && isUuid(claimedChatId)
              ? claimedChatId
              : crypto.randomUUID();
          const worktreeClaim =
            worktreeClaimsByChatRef.current.get(chatClaim) ??
            crypto.randomUUID();
          worktreeClaimsByChatRef.current.set(chatClaim, worktreeClaim);
          const createdWorktreeLocalId = cloudWorktreeLocalId(worktreeClaim);
          // New Task's plain-text first message travels with the create and
          // the server holds it until the first chat exists (REG-3094). Its
          // request id stays with the chat claim, so a retry is the same
          // create.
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
              ...(isGuest || autoSelected || modelDefinitionId === undefined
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
          // Tracked until the chat is adopted, which may be after this
          // command answers: an archive of the project meanwhile retires it.
          const create = trackChatCreate({
            workspaceLocalId: taskWorkspaceLocalId,
            worktreeLocalId: createdWorktreeLocalId,
          });
          let followed = false;
          // The row is on screen, holding the message, while the request is
          // in flight, so New Task can open it at once (REG-3094).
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
            // When to advance it, if it answers still pending (R42).
            let retryAfterSeconds: number | null = null;
            try {
              const created = await retryWhileProvisioning(
                () => {
                  // With canopy-web-core-client on, the same create over the
                  // web core, answered as the route answers (CAN-6093); one
                  // its params can't carry keeps the route.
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
              // Another request is already advancing this very create: follow
              // it like a 202. Anything else is this create's answer.
              if (
                error instanceof CloudRequestError &&
                error.code === 'cloud-worktree-provisioning-in-progress'
              ) {
                retryAfterSeconds = error.retryAfterSeconds;
              } else {
                // A create the server holds but could not finish (its setup
                // failed) keeps its row and message (REG-3094); its read
                // says which. A setup failure waits for the user's Retry.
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
                    // The server still owns this executable message: keep
                    // it held while the user funds it and explicitly retries.
                    patchWorktreeRow(held.worktree);
                    reportHeldFirstMessageCreditRefusal(
                      worktreeClaim,
                      chatClaim,
                    );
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
                  // Refused before any claim (CAN-7747): definite even when
                  // the confirmation read timed out.
                  (held !== undefined || isConversationV2Unavailable(error)) &&
                  (firstMessage === undefined ||
                    (unconfirmed === undefined &&
                      isDefiniteWorktreeCreateRefusal(error)))
                ) {
                  unconfirmedWorktreeRequestsRef.current.delete(chatClaim);
                  // Only an original typed refusal ends this request; a 404
                  // read cannot rule out a POST still validating its claim.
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
                  // A typed answer, so New Task reopens with the draft and
                  // says why (an older server refuses the field: reload).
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
                  // Keep the submission and claim retryable until the server
                  // confirms ownership; replaying this create is idempotent.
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
              // Complete (201): the stable row first, then its first chat on
              // it, then the groups that resolve against both.
              if (answer.worktree !== null) patchWorktreeRow(answer.worktree);
              echoSentFirstMessage(workspaceExternalId, answer.worktree);
              const settled = await settleCreatedChat(
                workspaceExternalId,
                answer.chat,
                create,
              );
              // A chat cannot sit on a row the projection does not carry:
              // an unreadable row is brought in, with its chat, by a refetch.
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
            // Pending (202): the stable row now, still being set up; its
            // first chat is adopted once the server has made it. The claim
            // survives a reload, which resumes the follow without re-sending
            // anything.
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

        // Tracked until the answer is adopted: an archive of this project
        // issued meanwhile retires the chat instead (CAN-2849).
        const create = trackChatCreate({
          workspaceLocalId: cloudWorkspaceLocalId(workspaceExternalId),
        });
        try {
          // BACKGROUND budget: this create sits behind the New Task progress row
          // ("Starting your chat"), which stays on screen and keeps the wait
          // legible, so it can afford the full backoff. It is also the call that
          // most often races a sandbox bind — the workspace POST that precedes it
          // returns 201 the moment the row exists, not the moment the sandbox is
          // ready.
          let body: {
            itemGroups?: unknown;
            chat: {
              externalId: string;
              capabilitySelections?: RemoteControlChatTabPluginSelections;
              capabilityBundles?: CloudChatSummary['capabilityBundles'];
            };
            warnings?: unknown;
          };
          try {
            body = await fetchJsonWhileProvisioning<typeof body>(
              chatsPathFor(workspaceExternalId),
              'background-workspace-sandbox',
              {
                method: 'POST',
                headers: {
                  'Content-Type': 'application/json',
                  ...WEB_CLIENT_SURFACE_HEADERS,
                },
                // No title: an untitled chat is what lets its first turn name it
                // (`nameChatFromPrompt`). The projection renders "New task" until
                // then, so the row is never blank.
                //
                // The policy fallback rides along for the same reason it rides the
                // send: this route refuses an absent override when the persona
                // default is org-blocked, so without it an enforcing org cannot
                // create a chat at all. `undefined` in every other case.
                body: JSON.stringify({
                  externalId: claimedChatId,
                  ...(typeof payload.sidebarItemGroupId === 'string'
                    ? { sidebarItemGroupId: payload.sidebarItemGroupId }
                    : {}),
                  // A guest sends only a model it picked itself: with none,
                  // the server pins the guest default.
                  modelDefinitionId: autoSelected
                    ? undefined
                    : isGuest
                      ? selectedModel
                      : modelDefinitionId,
                  ...(autoSelected ? { modelSelectionMode: 'AUTO' } : {}),
                  thinkingLevel,
                  pluginSelections: payload.pluginSelections,
                  ...(fastMode === undefined ? {} : { fastMode }),
                }),
              },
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
                : modelLibraryRecoveryOf(error, isGuest);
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
          if (body.itemGroups !== undefined) {
            const workspaceLocalId = cloudWorkspaceLocalId(workspaceExternalId);
            applyCloudGroups(
              workspaceLocalId,
              cloudItemGroupStateSchema.parse(body.itemGroups),
            );
            publishCloudItemGroupChange(workspaceLocalId);
          }
          if (creditRecoveryChatIdRef.current !== null) {
            dismissCreditRecovery();
          }
          const createdSelections = isRecord(body.chat.capabilitySelections)
            ? body.chat.capabilitySelections
            : isRecord(payload.pluginSelections) &&
                body.chat.capabilityBundles === undefined &&
                capabilitySelectionsKey(payload.pluginSelections) ===
                  capabilitySelectionsKey({})
              ? payload.pluginSelections
              : undefined;
          if (createdSelections !== undefined) {
            createdCapabilitySelectionsRef.current.set(
              toCloudChatLocalId(body.chat.externalId),
              capabilitySelectionsKey(createdSelections),
            );
          }
          if (
            (await settleCreatedChat(
              workspaceExternalId,
              body.chat,
              create,
            )) === 'archived'
          ) {
            return commandError(commandId, CLOUD_TASK_PROJECT_ARCHIVED);
          }
          // The shell opens this chat and then sends New Task's message to it;
          // the chat loads until that send has put the message on screen.
          if (payloadFirstMessageText(payload) !== null) {
            const createdChatId = toCloudChatLocalId(body.chat.externalId);
            firstSendChatIdsRef.current.add(createdChatId);
            setTranscriptPendingChatIds((current) =>
              current.includes(createdChatId)
                ? current
                : [...current, createdChatId],
            );
            // A send that never arrives must not leave the chat loading with
            // a read-only composer: release it after a bounded wait.
            setTimeout(
              () => settleFirstSendChat(createdChatId),
              FIRST_SEND_PENDING_MAX_MS,
            );
          }
          recordCompletedCommand(commandId);
          return {
            commandId,
            queuedWhileReconnecting: false,
            // The shell matches this against the projected worktree ids, which
            // are `cloud:task:<externalId>`.
            result: { id: cloudWorktreeLocalId(body.chat.externalId) },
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
        try {
          await archiveOptimistically(
            {
              url: `/cloud/chats/${encodeURIComponent(cloudExternalIdOf(chatId))}?scope=tab`,
              method: 'DELETE',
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
        // The repository row outlives the closed tab. Re-publish its roots so
        // a mounted explorer switches to a surviving chat, or the no-chat state.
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
        // A repository row's group membership is its member chat's (R33),
        // which the server drops when that chat closes (REG-3022): read the
        // groups again rather than keep a membership the row no longer has.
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
        // Chat-tab "+": a fresh core session rendered as a tab on the same
        // worktree, attached to the sibling session's sandbox.
        //
        // The UI minted the chat id optimistically, as a BARE uuid; adopting it
        // as the Core externalId is what makes a retried create idempotent
        // (the service answers a colliding id from the existing row). The
        // projection then emits it as `cloud:<uuid>`, which is the id every
        // later command for that tab resolves to — see `toCloudChatLocalId`.
        if (!worktreeLocalId) {
          return commandError(commandId, 'no worktree');
        }
        // Explicitly the payload's id, NOT the resolved `chatId` above: its
        // worktree fallback would adopt the TASK chat's external id, and the
        // service would answer that collision from the existing row instead of
        // creating a tab.
        const optimisticChatId =
          typeof payload.chatId === 'string'
            ? toCloudChatLocalId(payload.chatId)
            : null;
        const workspaceExternalId = workspaceExternalIdFor(workspaceLocalId);
        if (!workspaceExternalId) {
          return commandError(commandId, 'no cloud project');
        }
        const tabWorkspaceLocalId = cloudWorkspaceLocalId(workspaceExternalId);
        // A tab in an existing worktree never needs the creation gates.
        const tabRefusal = executionRefusal(tabWorkspaceLocalId);
        if (tabRefusal !== null) return tabRefusal;
        // A repository row is its worktree (REG-3022): the tab is bound to it
        // by id, and joins the row's task when it has one. A row whose tabs
        // were all closed takes the new chat as its task. A Cowork row is its
        // task chat.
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
        // Tracked until the answer is adopted: an archive of this task (or its
        // project) issued meanwhile retires the tab instead (CAN-2849). That
        // needs no report — the task it was for is gone from the page.
        const create = trackChatCreate({
          workspaceLocalId: tabWorkspaceLocalId,
          worktreeLocalId,
        });
        try {
          let body: { chat: unknown };
          try {
            body = await fetchJson<{ chat: unknown }>(
              chatsPathFor(workspaceExternalId),
              {
                method: 'POST',
                headers: {
                  'Content-Type': 'application/json',
                  ...WEB_CLIENT_SURFACE_HEADERS,
                },
                body: JSON.stringify({
                  ...tabBinding,
                  externalId:
                    optimisticChatId === null
                      ? undefined
                      : cloudExternalIdOf(optimisticChatId),
                  // See the task-chat create above: an absent override is refused
                  // outright when the persona default is org-blocked.
                  ...modelBody(workspaceExternalId),
                }),
              },
            );
          } catch (error) {
            if (isInsufficientCreditsRefusal(error)) {
              setSendError(null);
              // Without a chat the page names, the row's own chat: a Cowork
              // task chat, a repository row's task, or for a repository row
              // with no chat left the tab being created.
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
            // Core can't start a v2 chat yet (CAN-7747): the tab rolls back,
            // so say why and leave New chat to try again.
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
        // The shell's post-create overview refresh: re-fetch chats so the new
        // worktree lands in the state prop. `files` scope backs the Files tab
        // (artifact projection). Other hydration scopes (scripts / pipelines /
        // worktree_actions) succeed as no-ops — a refetch there would loop,
        // and there is nothing to hydrate.
        const scope = typeof payload.scope === 'string' ? payload.scope : '';
        if (scope === 'overview') {
          // The refresh that trails a confirmed archive or a patched worktree
          // edit finds the projection already reconciled (CAN-2837, REG-3022);
          // every other overview request is a genuine refetch.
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
          // `publishFileRoots` absorbs only the optional sandbox-path refresh.
          // A failure to publish even fallback roots deliberately rejects this
          // command, which the New Task composer surfaces as error + Retry.
          await publishFileRoots(workspaceLocalId, worktreeLocalId, true);
        } else if (scope === 'diff' && worktreeLocalId) {
          // The activity panel opened on a repository worktree (REG-3024).
          // A non-waking read; a Cowork task or a disabled reader is a no-op.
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
        // Auto is a MODE, not a model: the PATCH deliberately omits
        // `modelDefinitionId` so the chat keeps its last concrete model as the
        // deterministic fallback the server routes against.
        if (!chatId) return commandError(commandId, 'invalid chat');
        if (payload.model !== undefined) {
          return commandError(commandId, 'invalid model');
        }
        return chainChatOperation(chatId, async () => {
          await awaitRebuild();
          // Auto needs unlocked access; the picker locks the row from the
          // access it holds, which can be stale by the time this lands.
          const refused = (error: unknown): never => {
            const recovery = modelLibraryRecoveryOf(error, isGuest);
            if (recovery !== null) {
              onModelLibraryRefusalRef.current?.({ recovery, chatId });
            }
            throw error;
          };
          const connection = webCoreRef.current;
          const target = webCoreChatTarget(shellStateRef.current, chatId);
          let mode: 'auto' | 'manual' = 'auto';
          if (connection !== null && target !== null) {
            // The web core answers no chat; it applied Auto (CAN-6092).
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
          // A refresh replaces the shell projection wholesale. Let its stale
          // snapshot land first, then apply the successful PATCH so the picker
          // cannot visibly revert to the pre-selection model.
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
            // A first pick of a gateway row answers with its new Core id. Only
            // the selected owner's catalog is ever re-projected (CAN-3464).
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
            const recovery = modelLibraryRecoveryOf(error, isGuest);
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
        // Capability hot-swap (REG-2782): the picker's selections resolve
        // server-side into a digested bundle. Same digest as active → revert;
        // anything else is STAGED and applies at the next turn boundary (the
        // send path hands the pending bundle to Core and promotes it), which
        // is what the composer's "applies next turn" notice reflects.
        if (!chatId) return commandError(commandId, 'no chat');
        const selections = isRecord(payload.selections)
          ? payload.selections
          : null;
        if (selections === null) {
          return commandError(commandId, 'no selections');
        }
        let result: CloudCapabilitiesResponse | null;
        try {
          // Queued on the chat's save chain so two rapid Saves reach the
          // server in the order they were made, and so the next send can wait
          // this staging out before posting its message.
          result = await chainCapabilitySave(chatId, () =>
            saveChatCapabilities(
              webCoreRef.current,
              shellStateRef.current,
              chatId,
              selections,
            ),
          );
        } catch (error) {
          if (error instanceof CloudRequestError && error.status === 400) {
            return commandError(commandId, 'invalid capability selections');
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
        // "Set label" and "Hide" are the same shell command, told apart by
        // which field of the patch is set.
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
          // A repository row is a `CloudWorktree` (REG-3022): its label,
          // visibility and tracked base branch are its own metadata, edited
          // whether or not new worktrees are available. A label is a display
          // name, not a git rename; the base branch is comparison metadata.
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
                  // The editor shows the root's base (REG-3023): a multi-repo
                  // worktree's PATCH names the repository it changes. A
                  // worktree moved by Add repository may keep a sibling or
                  // rootless layout with no manifest root id, so the root is
                  // named by its own row id, which every layout accepts.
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
          // Patched, not refetched, so no stream in the worktree is torn
          // down; an answer it cannot read is brought in by a refetch. A
          // patched answer also answers the shell's trailing overview refresh
          // (`reconciledOverviewRef`).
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
        // A Cowork row IS its task chat, so a label is that chat's title.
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
        // Empty clears the custom title; the projection's placeholder takes
        // over rather than the row rendering blank.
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
        // An explicit rename always wins over the background title upgrade —
        // the server enforces that with a compare-and-set on the derived title,
        // and dropping the pending entry here keeps the client from collecting
        // a generation that can no longer land. Clearing the title permits
        // fresh background naming after the next accepted message.
        cancelTitleRefresh(cloudChatLocalId(taskChatExternalId));
        if (title === null)
          unnamedChatsRef.current.add(cloudChatLocalId(taskChatExternalId));
        else
          unnamedChatsRef.current.delete(cloudChatLocalId(taskChatExternalId));
        // Patched, not refetched: a rename must not tear down the streams of a
        // turn running in the very task being renamed. The patch re-projects
        // the workspace block, so the worktree label and the tab's summary
        // title move together.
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
        // Soft archive: the task chat (and its tabs) leave every listing while
        // Core keeps the sessions and their transcripts. A repository
        // worktree's archive (REG-3022 C7) saves its changes first, as a
        // server job, and says in product copy why it did not finish: paused
        // on a choice its notice offers, or refused.
        if (!worktreeLocalId) return commandError(commandId, 'no cloud task');
        const repositoryWorktree =
          shellStateRef.current !== null &&
          isCloudRepositoryWorktree(shellStateRef.current, worktreeLocalId);
        // Patched, not refetched: the rows leave the projection before the
        // DELETE is answered. The shell's own follow-up overview refresh
        // carries no id: with a desktop leg on screen the page routes it
        // there, and without one it comes back here, where the confirmed
        // archive has already reconciled the projection — so it is answered
        // from that projection rather than with another bootstrap, for the
        // length of the task this command resolves in
        // (`reconciledOverviewRef`).
        try {
          await archiveCloudWorktree(
            worktreeLocalId,
            payload.mode === 'delete' ? 'delete' : 'archive',
          );
        } catch (error) {
          // The hook has already refetched to bring the rows back; what is
          // left is telling the user why they came back.
          const message = !repositoryWorktree
            ? CLOUD_ARCHIVE_FAILED
            : error instanceof Error
              ? error.message
              : CLOUD_WORKTREE_ACTION_FAILED_MESSAGE;
          // A paused archive's banner is the worktree lifecycle's: it names
          // the worktree once per block and takes it back when it resolves.
          if (!(error instanceof CloudWorktreeArchivePausedError))
            setSendError(message);
          return commandError(commandId, message);
        }
        armReconciledOverview();
        recordCompletedCommand(commandId);
        return { commandId, queuedWhileReconnecting: false };
      }

      if (request.type === 'portal.worktree.reorder') {
        // Chat ordering within a cloud workspace has no persisted counterpart.
        // Reporting the failure makes the shell revert its optimistic drag.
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
        // Stop on New Task's first message before it went in (REG-3094):
        // the reserved first chat's cancel takes it back, chat or not.
        if (payload.withdrawFirstMessage === true) {
          // The server holds the message from the create's claim, long before
          // the create answers, so the withdrawal goes at once. Only a create
          // that has not claimed yet answers 404 (no worktree, no chat): try
          // again until that create is answered.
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
        // Stop clears the chat's cards at once, as on desktop; one that did
        // not stop anything brings them back.
        const showCards = cloudInteractionStore.hideForStop(chatId);
        // With the flag on, the chat's web core thread stops the turn the web
        // core reports running, read at this click (CAN-6092).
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
            // CAN-7747: a v1 chat is read-only on the web; nothing is cancelled
            // over REST. A Stop that stopped nothing still reports failure.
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
      reportHeldFirstMessageCreditRefusal,
      isGuest,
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
    // Cleared first, so a closed load-error card shows again if this fails too.
    setBootstrapError(null);
    requestReload();
  }, [requestReload]);
  // Back online after an outage, or on any later connection: the projects
  // are read again, not trusted. The generation whose listing was read, and
  // whether an outage came before any (an offline start); a later generation
  // after either hides the projects until a read requested under it succeeds.
  const [webCoreRead, setWebCoreRead] = useState({
    generation: 0,
    outage: false,
  });
  // The generation awaiting its read, with the retry of a failed one.
  const webCoreReadRef = useRef<{
    readonly generation: number;
    timer: ReturnType<typeof setTimeout> | null;
  } | null>(null);
  const endWebCoreRead = useCallback((): void => {
    const timer = webCoreReadRef.current?.timer;
    if (timer) clearTimeout(timer);
    webCoreReadRef.current = null;
  }, []);
  // Reads the listing under `generation`. Its waiter settles once the rows
  // are published, before the transcript fan-out ends, or when the read
  // fails: a failed read keeps them hidden and reads again, backing off,
  // until one succeeds or the connection changes.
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
  // A chat the reconnect held is read once its sidebar row is on screen, so
  // no shown row keeps its running state or activity from before the outage.
  // shortcut: reads per shown row; drop it once the listing carries each
  // chat's running state and last activity (CAN-6111).
  const unreadChatKey = Object.keys(bootstrap?.unreadByChat ?? {})
    .sort()
    .join(' ');
  // A collapsed group's header shows its members' activity with no rows
  // mounted, so its held members are read as if shown.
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
      // Capped like the rebuild gate: a wedged refetch answers "not listed".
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
    // The owner moved while this was out: the answer is the previous owner's
    // and must not be offered, or reported, for the one now selected.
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
  // A picked gateway model's `byog/` row becomes its Core definition on the
  // server (CAN-5811). Refetch once per newly unlisted chat model so the row
  // carries the id the chat now reports; the picker's optimistic `byog/`
  // selection then clears itself. Other owners' or retired models stay
  // unlisted, so each id is tried once; a failed refetch is retried on a
  // later run, a few times at most.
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
  // Read from the raw listing rows, not the projection: the sidebar entity is
  // `type: 'cowork'` for every cloud project, and that never decides execution.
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
  // The owner comes from the projection, which also carries a project created
  // since the last listing; the full name from the execution read beside it.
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
          ...streamingActivity.bootstrapActiveChatIds,
          ...streamingActivity.optimisticPendingChatIds,
          ...[...streamingActivity.liveMessages.values()].map(
            (event) => event.chatId,
          ),
        ]),
        unknownChatIds: new Set(
          Object.keys(bootstrap?.unknownStreamLivenessByChat ?? {})
            .map(cloudChatLocalId)
            // A settled stream is newer evidence than bootstrap uncertainty.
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
    // One binding, so one events stream, per chat, however many listings
    // place it (CAN-5654).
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
    // The session and protocol the listing names per chat (CAN-6744): bound
    // with no discovery read. Flag off, every chat discovers as before.
    const listedSessions = new Map(
      (webCoreEnabled ? (bootstrapShell?.workspaces ?? []) : []).flatMap(
        (workspace) =>
          workspace.chats.flatMap((chat) =>
            chat.protocolVersion !== undefined &&
            chat.sharedFrom === undefined &&
            !refusedListedV2.has(cloudChatLocalId(chat.externalId))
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
    refusedListedV2,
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
        // Refused as a send is, even if it went offline while queued (CAN-7248).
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
  // An opened chat's binding is never a background one.
  const bindingBackgroundChatIds = useMemo(
    () =>
      earlyActivatedChatIds.length === 0
        ? backgroundBindingChatIds
        : new Set(
            [...backgroundBindingChatIds].filter(
              (chatId) => !earlyActivatedChatIds.includes(chatId),
            ),
          ),
    [backgroundBindingChatIds, earlyActivatedChatIds],
  );
  const bindings =
    conversationBindingDescriptors.length === 0
      ? null
      : // The callback reads its ref only when the resource projects a message.

        createElement(CloudConversationBindings, {
          bindings: conversationBindingDescriptors,
          backgroundChatIds: bindingBackgroundChatIds,
          queueRoute: webCoreQueue,
          bindFromWebCoreThreads: webCoreEnabled,
          ...(discoveryOnlyChatIds === undefined
            ? {}
            : { discoveryOnlyChatIds, onDiscoveredV2: recordDiscoveredV2 }),
          onListedV2Refused: recordRefusedListedV2,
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
        ].filter((chatId) => !refusedListedV2.has(chatId))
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
    continueTerminalChat,
    forkTerminalChat,
    sendCommand,
  };
}
