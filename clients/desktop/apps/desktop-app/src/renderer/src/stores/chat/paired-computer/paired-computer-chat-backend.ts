import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import {
  IPC_CHANNELS,
  type ChatVisualReadResult,
} from '@canopy/desktop-shared/types';
import type {
  ApprovalAutoResolvedEvent,
  ApprovalMode,
  ApprovalPromptDecision,
  ApprovalRequestEvent,
  ApprovalResolvedDefaultRequest,
  ChatActiveSessions,
  ChatCancelResult,
  ChatCommand,
  ChatCommandEnvelope,
  ChatCommandResult,
  ChatEvent,
  ChatGetStateRequest,
  ChatInterestDeclaration,
  ChatLoadTabsRequest,
  ChatQueueUpdatedEvent,
  ChatRuntimeState,
  ChatRuntimeStatus,
  ChatSendMessageRequest,
  ChatSendMessageResult,
  ChatStateChangedEvent,
  ChatStateScopesDeclaration,
  ChatStateSnapshot,
  ChatTabsFile,
  ChatTranscriptPageRequest,
  McpQuestionAnswer,
  PairedComputerState,
  PairedComputerUpdate,
  PairedComputersApi,
  TrackedPlanListWithSkippedResult,
  WorktreePrStatus,
  WorkflowRunState,
  ActivityReadTaskOutputResponse,
  ActivityReadWorkflowAgentTranscriptResponse,
  WorktreeSummaryData,
  WorktreeSummaryGeneratingEvent,
  WorktreeSummaryUpdatedEvent,
} from '@canopy/desktop-shared/types';
import type {
  LiveBgTasksPush,
  LiveBgTasksRead,
} from '../../liveBackgroundTaskStore';
import type { ChatInputDeliveryAction } from '@canopy/protocol/remote-control/shell';
import {
  CHANNEL_UNAVAILABLE_CODE,
  chatStateUsesCodex,
  inheritedPersistentPromptTarget,
  requestsCodexPersistentEffort,
} from '@canopy/protocol/remote-control';
import { pairedComputerAddress } from '@/stores/remoteControlStore';
import { deliverPairedPlansPush } from './activity-seam';
import type {
  PairedToolOutputRead,
  PairedToolOutputSource,
  PairedVisualRead,
} from './tool-output-seam';
import { PAIRED_IMAGE_BUSY, type PairedImageSource } from './image-seam';
import { isPairedSessionOver } from './connection-store';
import {
  isCapabilityUnavailable,
  type ChatBackend,
  type ChatBackendApprovalsApi,
  type ChatBackendCancelRequest,
  type ChatBackendCancelResult,
  type ChatBackendChatApi,
  type ChatBackendScope,
  type ChatBackendSecretRequestApi,
} from '../backend';

type TranscriptPage = Awaited<
  ReturnType<ChatBackendChatApi['getTranscriptPage']>
>;
import {
  buildOneWindowAnswerQuestionEnvelope,
  generateOneWindowId,
  buildOneWindowApprovalResponse,
  buildOneWindowCancelRequest,
  buildOneWindowModelChangeRequest,
  buildOneWindowModelSelectionPatchEnvelope,
  buildOneWindowModesPatchEnvelope,
  buildOneWindowPluginSelectionsPatchEnvelope,
  buildOneWindowCreateChatEnvelope,
  buildOneWindowReadStateCommandEnvelope,
  buildOneWindowSendCommandEnvelope,
  buildPairedTranscriptPageRequest,
  buildOneWindowMarkUnreadCommandEnvelope,
  pairedComputerUnavailable,
  pairedPlanApprovalIds,
  pairedPluginSelections,
  parsePairedDeviceProject,
  parsePairedDeviceScope,
  parsePairedDeviceTarget,
  qualifyActiveSessions,
  qualifyApprovalAutoResolvedEvent,
  qualifyApprovalCancelledEvent,
  qualifyApprovalRequestEvent,
  qualifyChatEvent,
  qualifyChatStateChangedEvent,
  qualifyChatStateSnapshot,
  qualifyPairedId,
  qualifyQueueUpdatedEvent,
  qualifyTabsFile,
  sanitizePairedTranscriptPage,
  translateSendCommandResult,
  type PairedChatModeSetting,
  type PairedReadStateCommandType,
} from './translate';
import {
  isPairedLocalChatId,
  pairedLiveBgTasks,
  pairedLiveChatState,
  pairedTrackedPlans,
  pairedWorkflowRun,
  pairedTaskOutput,
  pairedWorkflowAgentTranscript,
  pairedWorktreeSummary,
} from './activity-reads';
import { pairedWorktreePrStatus } from './pull-request-reads';
import type { PairedPrRefresh } from '../../githubStore';
import {
  mintPairedFenceToken,
  pairedDeviceReadFence,
  pairedReadFence,
  type PairedFenceToken,
} from './account-generation';
import type {
  ChatResolvePlanExitResult,
  TranscriptReadClient,
} from '@canopy/app-core';
import { resolveIpcOperationFailure } from '@/lib/ipc-operation-failure';
import {
  createChannelTranscriptReadClient,
  createChatRecoveryHandlers,
} from '@canopy/ipc-canopy-client';
import {
  CoreChatVisualReadResultSchema,
  type ChatPlanReviewApproval,
} from '@canopy/protocol/canopy-core';
import {
  pluginCatalogFromResult,
  type RemoteControlChatTabPluginSelections,
  type RemoteControlPluginCatalog,
} from '@canopy/protocol/remote-control/shell';

export interface PairedComputerChatBackendOptions {
  readonly getApi: () => PairedComputersApi | null;
  readonly onConnectionState?: (
    deviceId: string,
    state: PairedComputerState,
  ) => void;
  readonly onDeviceReconnectEpoch?: (deviceId: string) => void;
  readonly onConnectionCleared?: (deviceId?: string) => void;
  readonly onModelCatalogCleared?: (deviceId?: string) => void;
  readonly onDeviceReconnected?: (
    deviceId: string,
    scopes: readonly ChatGetStateRequest[],
  ) => void;
  readonly onPendingApprovalsSnapshot?: (
    deviceId: string,
    approvals: readonly ApprovalRequestEvent[],
  ) => void;
  /**
   * Whether the store is loading this scope for the first time. Only a failed
   * first load is kept for the reconnect retry; other reads, such as a turn
   * confirmation, are not.
   */
  readonly isScopeLoading?: (scope: ChatGetStateRequest) => boolean;
  /**
   * Whether the signed-in account is unconfirmed (CAN-8042). While it is,
   * pushes from paired computers are held, and reads of their chats,
   * queues and approvals install nothing.
   */
  readonly isAccountUnconfirmed?: () => boolean;
  /**
   * Waits until an unconfirmed account settles; `false` when the bounded
   * wait ran out still unconfirmed (CAN-8042).
   */
  readonly waitForAccountSettled?: () => Promise<boolean>;
  /**
   * The most the held pushes may take, as serialized characters; the
   * oldest go past it. Defaults to 32 MiB.
   */
  readonly maxHeldPushChars?: number;
  readonly getRevisionedRuntime?: (target: {
    readonly projectId: string;
    readonly worktreeId: string;
    readonly chatId: string;
  }) => ChatRuntimeState | undefined;
}

interface PairedTaskScope {
  readonly projectId: string;
  readonly worktreeId: string;
}

/** A paired task's pull request status push, its ids qualified (CAN-7778). */
export interface PairedPrStatusPush {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly status: WorktreePrStatus | null;
}

/**
 * A paired task whose plans changed there, its ids qualified (CAN-7777): its
 * bounded list is read again, rather than a pushed plan applied past it.
 */
export interface PairedPlansPush {
  readonly projectId: string;
  readonly worktreeId: string;
}

/** A paired task's summary push, its ids qualified (CAN-7777). */
export type PairedSummaryPush =
  | ({ readonly kind: 'summary' } & WorktreeSummaryUpdatedEvent)
  | ({ readonly kind: 'generating' } & WorktreeSummaryGeneratingEvent);

/** A paired chat by its qualified ids. */
type PairedChatTarget = Parameters<typeof parsePairedDeviceTarget>[0];

export interface PairedComputerChatBackendCore {
  readonly backend: ChatBackend;
  readonly setInterest: (declaration: ChatInterestDeclaration) => Promise<void>;
  readonly reacquireRemoteControlOffDevices: () => void;
  /** The person reopens a session its host ended (CAN-8711). */
  readonly reopenEndedDevice: (deviceId: string) => void;
  readonly isDeviceEnded: (deviceId: string) => boolean;
  /**
   * Stops retrying an open scope whose snapshot read failed, once its view
   * closed (CAN-7949).
   */
  readonly forgetFailedOpenScope: (scope: ChatGetStateRequest) => void;
  /**
   * Forgets an unpaired computer's ended session, pending reopen and failed
   * open scopes, so pairing it again starts clean (CAN-8757).
   */
  readonly forgetDevice: (deviceId: string) => void;
  /**
   * A paired computer's plugin catalog for one of its projects (CAN-8379),
   * read only where it announces `pluginCatalog`. Its ids are that
   * computer's: they go back only to it, in its chat's plugin patch.
   */
  readonly readPluginCatalog: (
    projectId: string,
  ) => Promise<RemoteControlPluginCatalog>;
  /**
   * A paired chat's plugin selections as that computer saved them
   * (CAN-8379), in the hosted shape, for the picker's draft only: they never
   * reach this window's chat tab, so nothing here resolves them.
   */
  readonly readPluginSelections: (req: {
    readonly projectId: string;
    readonly worktreeId: string;
    readonly chatId: string;
  }) => Promise<RemoteControlChatTabPluginSelections>;
  /**
   * A paired task's live background tasks (CAN-7777), where that computer
   * announces `activityReads`: validated, chat ids qualified. Its pushes,
   * for a declared scope only, likewise.
   */
  readonly readLiveBackgroundTasks: (
    scope: PairedTaskScope,
  ) => Promise<LiveBgTasksRead>;
  readonly onLiveTasksPush: (
    cb: (event: LiveBgTasksPush) => void,
  ) => () => void;
  /**
   * A paired task's summary (CAN-7777), where that computer announces
   * `activityReads`: validated, or null when it has none yet. Its pushes,
   * for a declared scope only, likewise.
   */
  readonly readWorktreeSummary: (
    scope: PairedTaskScope,
  ) => Promise<WorktreeSummaryData | null>;
  readonly onSummaryPush: (cb: (push: PairedSummaryPush) => void) => () => void;
  /**
   * Asks a paired task's computer to regenerate its summary (CAN-8903),
   * where it announces `summaryRefresh`; the result arrives as its summary
   * push.
   */
  readonly refreshWorktreeSummary: (scope: PairedTaskScope) => Promise<void>;
  /**
   * A paired chat's workflow run (CAN-8572), where that computer announces
   * `workflowRuns`: named by ids only, validated, or null when it has none.
   */
  readonly readChatWorkflowRun: (
    target: PairedChatTarget,
    runId: string,
  ) => Promise<WorkflowRunState | null>;
  /**
   * One of that run's agents' transcripts (CAN-9219), where that computer
   * announces `workflowAgentTranscripts`: named by ids only, validated, or
   * no lines.
   */
  readonly readChatWorkflowAgentTranscript: (
    target: PairedChatTarget,
    runId: string,
    agentId: string,
  ) => Promise<ActivityReadWorkflowAgentTranscriptResponse>;
  /**
   * A background task's output (CAN-8752), where that computer announces
   * `backgroundOutput`: named by the chat's and the task's ids only,
   * validated, or not found.
   */
  readonly readTaskOutput: (
    target: PairedChatTarget,
    taskId: string,
  ) => Promise<ActivityReadTaskOutputResponse>;
  /**
   * Its delegated agents' child transcripts (CAN-9185), where that computer
   * announces `delegationPages`: the bounded reads web Remote Control makes,
   * sent with that computer's own ids.
   */
  readonly delegationPageReads: TranscriptReadClient;
  /**
   * One page of a paired tool result's full output (CAN-9186), where that
   * computer announces `toolOutput`: named by ids and its reference only.
   */
  readonly readToolOutput: PairedToolOutputSource['read'];
  /** Stops a paired tool output read; a request already settled ignores it. */
  readonly cancelToolOutput: PairedToolOutputSource['cancel'];
  /** A paired chat's saved image by ids, under `images` (CAN-9186). */
  readonly readImageBlock: PairedImageSource;
  /**
   * One byte range of a paired tool result's visual (CAN-9383), where that
   * computer announces `chatVisuals`: named by ids and its reference only.
   */
  readonly readVisual: PairedToolOutputSource['readVisual'];
  /**
   * Asks a paired task's computer to look up its pull request with its own
   * GitHub credentials (CAN-7778), where it announces `pullRequestReads`;
   * the status arrives as a push, for a declared scope only, validated. A
   * known-PR refresh answers whether that computer knew one.
   */
  readonly refreshPullRequest: (
    scope: PairedTaskScope,
    refresh: PairedPrRefresh,
  ) => Promise<boolean>;
  readonly onPrStatusPush: (
    cb: (push: PairedPrStatusPush) => void,
  ) => () => void;
  /**
   * A paired task's tracked plans (CAN-7777), where that computer announces
   * `activityReads`: bounded and qualified, read only. Its pushes, for a
   * declared scope only, likewise.
   */
  readonly readTrackedPlans: (
    scope: PairedTaskScope,
  ) => Promise<TrackedPlanListWithSkippedResult>;
  readonly onPlansPush: (cb: (push: PairedPlansPush) => void) => () => void;
  /**
   * One `terminal` call on a paired task's computer (CAN-7779), where it
   * announces `terminal`, with that computer's own ids: a reply that another
   * account, a sign-out or an unpairing overtook is retired.
   */
  readonly invokeTerminal: (
    deviceId: string,
    channel: string,
    request: Readonly<Record<string, unknown>>,
    fence?: PairedFenceToken,
  ) => Promise<unknown>;
  /**
   * Once the account is confirmed the same: replays the pushes held while
   * it was unconfirmed, in order, and reads every computer's approvals.
   */
  readonly releaseHeldUpdates: () => void;
  readonly closeAll: () => void;
  /**
   * The only way to send to, or stop, a paired computer's chat: each needs
   * the fence token of the person's own Send or Stop (CAN-8042).
   */
  readonly dispatch: {
    readonly sendMessage: (
      fence: PairedFenceToken,
      req: ChatSendMessageRequest,
    ) => Promise<ChatSendMessageResult>;
    readonly cancel: (
      fence: PairedFenceToken,
      req: ChatBackendCancelRequest,
    ) => Promise<ChatBackendCancelResult>;
    /**
     * A chat's model, under the fence of the person's pick (CAN-8345).
     * Resolves whether the paired computer took it.
     */
    readonly changeModel: (
      fence: PairedFenceToken,
      req: PairedChatModelChange,
    ) => Promise<boolean>;
    /** Auto on or off, under the fence of the person's pick (CAN-8345). */
    readonly setModelSelectionMode: (
      fence: PairedFenceToken,
      req: PairedChatModelSelectionMode,
    ) => Promise<ChatCommandResult>;
    /**
     * One thinking level or speed, under the fence of the person's pick
     * (CAN-8142).
     */
    readonly setMode: (
      fence: PairedFenceToken,
      req: PairedChatModeChange,
    ) => Promise<ChatCommandResult>;
    /**
     * A chat's plugin selections from that computer's catalog, under the
     * fence of the person's Save (CAN-8379).
     */
    readonly setPluginSelections: (
      fence: PairedFenceToken,
      req: PairedChatPluginSelectionsChange,
    ) => Promise<ChatCommandResult>;
    /**
     * A read or attention acknowledgement of a chat this window showed,
     * under the fence of that view (CAN-7866).
     */
    readonly acknowledgeReadState: (
      fence: PairedFenceToken,
      req: PairedReadStateRequest,
    ) => Promise<PairedReadStateOutcome>;
    /** The person's Mark as unread, under the fence of the click (CAN-8515). */
    readonly markUnread: (
      fence: PairedFenceToken,
      req: PairedMarkUnreadRequest,
    ) => Promise<PairedReadStateResult>;
    /**
     * A tool approval's answer, under the fence of the person's press
     * (CAN-8566). Resolves whether the paired computer settled it. The
     * `approvals` members stay refused, so nothing answers without a press.
     */
    readonly respondApproval: (
      fence: PairedFenceToken,
      req: PairedApprovalResponse,
    ) => Promise<boolean>;
    /**
     * A question's answer, under the fence of the person's press
     * (CAN-8566). Resolves once the paired computer applied it; its refusal
     * rejects with a {@link PairedQuestionAnswerRefusedError}. `command`
     * still refuses every answer, so nothing answers without a press.
     */
    readonly answerQuestion: (
      fence: PairedFenceToken,
      req: PairedQuestionAnswer,
    ) => Promise<void>;
    /**
     * A new chat with the id this window chose, under the fence of the
     * person's New chat (CAN-8567). The paired computer gives it its own
     * defaults.
     */
    readonly createChat: (
      fence: PairedFenceToken,
      req: PairedChatCreate,
    ) => Promise<ChatCommandResult>;
    /**
     * A queued row's Cancel, Steer, move or Edit, or a delivery row's
     * action, under the fence of the person's press (CAN-8532, CAN-8586).
     * Rejects with that computer's reason when it refuses.
     */
    readonly queueAction: (
      fence: PairedFenceToken,
      req: PairedQueueActionRequest,
    ) => Promise<void>;
    /**
     * Approves the chat's waiting plan exactly as that computer's own window
     * would (CAN-8569), every step under the fence of the person's click.
     */
    readonly resolvePlanExit: (
      fence: PairedFenceToken,
      req: PairedPlanApproval,
    ) => Promise<ChatResolvePlanExitResult>;
  };
}

/** The plan a paired chat's card approves, in this window's qualified ids. */
export interface PairedPlanApproval {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
  readonly approval: ChatPlanReviewApproval;
}

/**
 * A queued row's Cancel, Steer or move, by that computer's entry id, and
 * its Edit: the hold and the save at the revision seen (CAN-8586). Or a
 * delivery row's action, by its row id and the revision this window saw.
 */
export type PairedQueueAction =
  | { readonly kind: 'cancel'; readonly entryId: string }
  | { readonly kind: 'steer'; readonly entryId: string }
  | {
      readonly kind: 'move';
      readonly entryId: string;
      readonly beforeEntryId: string | null;
    }
  | {
      readonly kind: 'hold';
      readonly entryId: string;
      readonly locked: boolean;
      readonly acquisitionId?: string;
    }
  | {
      readonly kind: 'edit';
      readonly entryId: string;
      readonly text: string;
      readonly revision: number;
    }
  | {
      readonly kind: 'force';
      readonly entryId: string;
      readonly revision?: number;
    }
  | {
      readonly kind: 'delivery';
      readonly rowId: string;
      readonly rowRevision: number;
      readonly action: ChatInputDeliveryAction;
      readonly text?: string;
      /** The editor's session (CAN-8815), under `deliveryEditTokens`. */
      readonly editToken?: string;
    };

/** A queued row's action, in this window's qualified chat ids. */
export interface PairedQueueActionRequest {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
  readonly action: PairedQueueAction;
}

/** A paired question's answer, in this window's qualified ids. */
export interface PairedQuestionAnswer {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
  readonly questionId: string;
  readonly answers: readonly McpQuestionAnswer[];
}

/** A paired tool approval's answer, in this window's qualified ids. */
export interface PairedApprovalResponse {
  readonly requestId: string;
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
  readonly decision: ApprovalPromptDecision;
  readonly policyRevision?: number;
}

/** A paired chat's model change, in this window's qualified ids. */
export interface PairedChatModelChange {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
  readonly model: string;
  readonly executionHarness?: string;
  /** The person confirmed moving the chat to another provider here. */
  readonly providerSwitchConfirmed: boolean;
}

/** A paired chat's Auto, in this window's qualified ids. */
export interface PairedChatModelSelectionMode {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
  readonly mode: 'auto' | 'manual';
}

/** A paired chat's plugin selections, in this window's qualified ids. */
export interface PairedChatPluginSelectionsChange {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
  readonly selections: RemoteControlChatTabPluginSelections;
}

/** A paired chat's thinking level or speed, in this window's qualified ids. */
export interface PairedChatModeChange {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
  readonly setting: PairedChatModeSetting;
}

/** A new paired chat, in this window's qualified ids (CAN-8567). */
export interface PairedChatCreate {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

/** A chat this window showed, and what it saw of it (CAN-7866). */
export interface PairedReadStateRequest {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
  readonly type: PairedReadStateCommandType;
  /** The chat's marker revision this window saw. */
  readonly attentionVersion: number;
  /** The chat's committed transcript revision this window saw. */
  readonly transcriptRevision: number;
}

/** An outcome, and the revision the computer committed an applied one at. */
export interface PairedReadStateResult {
  readonly outcome: PairedReadStateOutcome;
  readonly revision?: number;
}

/** A chat the person marked unread here (CAN-8515). */
export interface PairedMarkUnreadRequest {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

/**
 * `conflict`: the chat was raised or written since, so its marker stays.
 * `dropped`: the account was being checked. `unavailable`: the computer
 * doesn't serve read state, or the call never reached it.
 */
export type PairedReadStateOutcome =
  | 'applied'
  | 'conflict'
  | 'refused'
  | 'dropped'
  | 'unavailable';

/** An acknowledgement made while the account was unconfirmed (CAN-7866). */
class PairedReadStateDroppedError extends Error {
  constructor() {
    super('The signed-in account is being checked.');
    this.name = 'PairedReadStateDroppedError';
  }
}

interface HeldDevice {
  readonly deviceId: string;
  readonly api: PairedComputersApi;
  readonly unsubscribeStateChanged: () => void;
  readonly unsubscribeUpdate: () => void;
  holdId: string | null;
  state: PairedComputerState | null;
  everConnected: boolean;
  wasDisconnected: boolean;
  disposed: boolean;
  activeCalls: number;
  holdPromise: Promise<PairedComputerState>;
  declaredScopes: ChatGetStateRequest[];
  declaredInterest: ChatInterestDeclaration | null;
  reconnectInFlight: boolean;
  reconnectQueued: boolean;
  approvalSyncSeq: number;
  readonly activeApprovalSyncs: Map<number, ApprovalDelta[]>;
}

type ApprovalDelta =
  | { readonly kind: 'request'; readonly event: ApprovalRequestEvent }
  | { readonly kind: 'remove'; readonly requestId: string };

const refuse = (member: string) => (): Promise<never> =>
  Promise.reject(pairedComputerUnavailable(member));

const noSubscription = (): (() => void) => () => undefined;

const ACTIVE_TURN_STATUSES: ReadonlySet<ChatRuntimeStatus> = new Set([
  'starting',
  'streaming',
  'awaiting_input',
  'completing',
]);

// The host serves a saved image of at most 5 MiB as a base64 data URL; 64
// covers its `data:<type>;base64,` prefix (CAN-9785).
const PAIRED_IMAGE_DATA_URL_LIMIT = 4 * Math.ceil((5 * 1024 * 1024) / 3) + 64;

function isByteCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function localScopeKey(scope: {
  readonly projectId: string;
  readonly worktreeId: string;
}): string {
  return `${scope.projectId}\u0000${scope.worktreeId}`;
}

function hasCapability(
  state: PairedComputerState | null,
  capability: string,
): boolean {
  return (
    state?.status === 'connected' && state.capabilities.includes(capability)
  );
}

function sameDeclaredScopes(
  a: readonly ChatGetStateRequest[],
  b: readonly ChatGetStateRequest[],
): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (
      a[i]?.projectId !== b[i]?.projectId ||
      a[i]?.worktreeId !== b[i]?.worktreeId
    ) {
      return false;
    }
  }
  return true;
}

function isChatStateChangedPayload(
  value: unknown,
): value is ChatStateChangedEvent {
  return (
    isRecord(value) &&
    value.schemaVersion === 1 &&
    typeof value.eventId === 'string' &&
    typeof value.projectId === 'string' &&
    typeof value.worktreeId === 'string' &&
    typeof value.revision === 'number' &&
    Array.isArray(value.changes)
  );
}

function isChatEventPayload(value: unknown): value is ChatEvent {
  return (
    isRecord(value) &&
    typeof value.projectId === 'string' &&
    typeof value.worktreeId === 'string' &&
    typeof value.chatId === 'string'
  );
}

function isChatQueueUpdatedPayload(
  value: unknown,
): value is ChatQueueUpdatedEvent {
  return (
    isRecord(value) &&
    typeof value.projectId === 'string' &&
    typeof value.worktreeId === 'string' &&
    typeof value.chatId === 'string' &&
    Array.isArray(value.queue)
  );
}

function isApprovalRequestPayload(
  value: unknown,
): value is ApprovalRequestEvent {
  return (
    isRecord(value) &&
    typeof value.requestId === 'string' &&
    typeof value.projectId === 'string' &&
    typeof value.worktreeId === 'string' &&
    typeof value.chatId === 'string' &&
    isRecord(value.details) &&
    typeof value.details.kind === 'string'
  );
}

function isApprovalCancelledPayload(
  value: unknown,
): value is { requestId: string } {
  return isRecord(value) && typeof value.requestId === 'string';
}

function isApprovalAutoResolvedPayload(
  value: unknown,
): value is ApprovalAutoResolvedEvent {
  return (
    isRecord(value) &&
    typeof value.requestId === 'string' &&
    typeof value.projectId === 'string' &&
    typeof value.worktreeId === 'string' &&
    typeof value.chatId === 'string'
  );
}

function isChatStateSnapshotPayload(
  value: unknown,
): value is ChatStateSnapshot {
  return (
    isRecord(value) &&
    value.schemaVersion === 1 &&
    typeof value.projectId === 'string' &&
    typeof value.worktreeId === 'string' &&
    typeof value.revision === 'number' &&
    isRecord(value.tabsFile) &&
    isRecord(value.runtimeByChatId) &&
    Array.isArray(value.queue)
  );
}

function isChatTabsFilePayload(value: unknown): value is ChatTabsFile {
  return (
    isRecord(value) &&
    value.version === 1 &&
    Array.isArray(value.tabs) &&
    typeof value.activeTabId === 'string'
  );
}

function isChatActiveSessionsPayload(
  value: unknown,
): value is ChatActiveSessions {
  return isRecord(value) && Array.isArray(value.activeChatIds);
}

function isTranscriptPagePayload(value: unknown): value is TranscriptPage {
  return (
    isRecord(value) &&
    Array.isArray(value.messages) &&
    typeof value.transcriptRevision === 'number'
  );
}

function isChatCommandResultPayload(
  value: unknown,
): value is ChatCommandResult {
  return (
    isRecord(value) &&
    typeof value.commandId === 'string' &&
    typeof value.revision === 'number' &&
    typeof value.outcome === 'string'
  );
}

function isBooleanPayload(value: unknown): value is boolean {
  return typeof value === 'boolean';
}

function isChatCancelResultPayload(value: unknown): value is ChatCancelResult {
  return isRecord(value);
}

function isApprovalMode(value: unknown): value is ApprovalMode {
  return value === 'ask' || value === 'auto' || value === 'full-access';
}

function hasAnyInterest(declaration: ChatInterestDeclaration | null): boolean {
  if (declaration === null) return false;
  return (
    declaration.focused.length > 0 ||
    declaration.warm.length > 0 ||
    (declaration.focusedRuns?.length ?? 0) > 0
  );
}

/**
 * A paired computer refused a question's answer, saying why (CAN-8566): the
 * question stays open there, for someone at that computer.
 */
export class PairedQuestionAnswerRefusedError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = 'PairedQuestionAnswerRefusedError';
  }
}

/** A paired send stopped while it waited for the account check (CAN-8042). */
export class PairedSendStoppedError extends Error {
  constructor() {
    super('Stopped before it was sent.');
    this.name = 'PairedSendStoppedError';
  }
}

/**
 * A paired send that waited for the account check to settle and timed out
 * (CAN-8042): nothing was sent, and its text is dropped.
 */
export class PairedAccountCheckTimeoutError extends Error {
  constructor() {
    super("Not sent: couldn't confirm the account.");
    this.name = 'PairedAccountCheckTimeoutError';
  }
}

function invokeDevice<T>(
  api: PairedComputersApi,
  deviceId: string,
  channel: string,
  args: unknown[],
  guard: (value: unknown) => value is T,
): Promise<T> {
  return api.invoke(deviceId, channel, args).then((result) => {
    if (!guard(result)) {
      throw new Error(
        `Unexpected response from paired computer on ${channel}.`,
      );
    }
    return result;
  });
}

/**
 * Paired-computer chat backend for the one-window desktop shell (CAN-7767).
 *
 * Talks exclusively through `window.api.pairedComputers` and the reviewed
 * `ONE_WINDOW_CAPABILITY_CHANNELS` allowlist. Every outgoing address is
 * stripped to the paired computer's local ID; every incoming payload is
 * qualified with `computer-<deviceId>:`. Unsupported members refuse with
 * `capability_unavailable`.
 */
export function createPairedComputerChatBackendCore(
  options: PairedComputerChatBackendOptions,
): PairedComputerChatBackendCore {
  const heldDevices = new Map<string, HeldDevice>();
  /** Pushes that arrived while the account was unconfirmed, in order. */
  const heldUpdates: {
    deviceId: string;
    update: PairedComputerUpdate;
    chars: number;
  }[] = [];
  let heldChars = 0;
  const maxHeldChars = options.maxHeldPushChars ?? 32 * 1024 * 1024;
  const MAX_HELD_UPDATES = 2000;
  /**
   * Scopes, by device and in the device's own ids, that lost a push past
   * the bound; they are read again when the hold is released. Past
   * MAX_DROPPED_SCOPES a device's entry becomes 'every-declared-scope'.
   */
  const droppedHeldScopes = new Map<
    string,
    | Map<string, { projectId: string; worktreeId: string }>
    | 'every-declared-scope'
  >();
  const MAX_DROPPED_SCOPES = 64;
  const accountUnconfirmed = (): boolean =>
    options.isAccountUnconfirmed?.() === true;
  /** A read that answers while the account is unconfirmed installs nothing. */
  function requireConfirmedAccount<T>(value: T): T {
    if (accountUnconfirmed())
      throw new Error(
        'The signed-in account is being checked; paired chats are paused.',
      );
    return value;
  }
  const declaredScopesByDevice = new Map<string, ChatGetStateRequest[]>();
  const declaredInterestByDevice = new Map<string, ChatInterestDeclaration>();
  const everHeldDevices = new Set<string>();
  const remoteControlOffDevices = new Set<string>();
  const endedDevices = new Set<string>();
  // Reopened by the person: a hold that's refused leaves them ended, so the
  // next Reconnect tries the whole reopen again (CAN-8711).
  const reopeningDevices = new Set<string>();
  const canonicalActiveTurnByChat = new Map<string, string>();
  const optimisticActiveTurnByChat = new Map<string, string>();
  const scopeRevisionByKey = new Map<string, number>();
  // Open scopes whose snapshot read failed, by device: the store drops them
  // from its declared scopes, so they are retried here when the computer
  // reconnects or Remote Control returns, until a read succeeds or the view
  // closes (CAN-7949).
  const failedOpenScopesByDevice = new Map<string, ChatGetStateRequest[]>();
  // Bumped when a scope is forgotten, and for every scope on closeAll, so a
  // first load that fails after its view closed is not kept.
  const failedScopeGenerations = new Map<string, number>();
  let closeEpoch = 0;
  // Bumped when a device's session ends, so a first load that was in flight
  // when it ended is not kept, even after a new hold clears endedDevices.
  const endedEpochByDevice = new Map<string, number>();

  const stateChangedListeners = new Set<
    (event: ChatStateChangedEvent) => void
  >();
  const chatEventListeners = new Set<(event: ChatEvent) => void>();
  const queueUpdatedListeners = new Set<
    (event: ChatQueueUpdatedEvent) => void
  >();
  const approvalRequestListeners = new Set<
    (event: ApprovalRequestEvent) => void
  >();
  const approvalCancelledListeners = new Set<
    (event: { requestId: string }) => void
  >();
  const approvalAutoResolvedListeners = new Set<
    (event: ApprovalAutoResolvedEvent) => void
  >();
  const liveTasksPushListeners = new Set<(event: LiveBgTasksPush) => void>();
  const summaryPushListeners = new Set<(push: PairedSummaryPush) => void>();
  const prStatusPushListeners = new Set<(push: PairedPrStatusPush) => void>();
  const plansPushListeners = new Set<(push: PairedPlansPush) => void>();

  function requireApi(): PairedComputersApi {
    const api = options.getApi();
    if (api === null) {
      throw pairedComputerUnavailable('Paired computer chats');
    }
    return api;
  }

  function recordRuntimeActiveTurn(
    qualifiedChatId: string,
    runtime: ChatRuntimeState | undefined,
  ): void {
    // Once canonical runtime arrives for this chat, any optimistic send ID is superseded.
    if (runtime !== undefined) {
      optimisticActiveTurnByChat.delete(qualifiedChatId);
    }
    const userMessageId = runtime?.activeTurn?.userMessageId;
    if (
      runtime !== undefined &&
      ACTIVE_TURN_STATUSES.has(runtime.status) &&
      typeof userMessageId === 'string' &&
      userMessageId.length > 0
    ) {
      canonicalActiveTurnByChat.set(qualifiedChatId, userMessageId);
      return;
    }
    if (runtime !== undefined && !ACTIVE_TURN_STATUSES.has(runtime.status)) {
      canonicalActiveTurnByChat.delete(qualifiedChatId);
    }
  }

  function recordSnapshotRuntime(snapshot: ChatStateSnapshot): void {
    const key = `${snapshot.projectId}/${snapshot.worktreeId}`;
    const previousRevision = scopeRevisionByKey.get(key) ?? -1;
    // Never let an older snapshot overwrite runtime state from a newer commit.
    if (snapshot.revision < previousRevision) return;
    scopeRevisionByKey.set(key, snapshot.revision);
    for (const tab of snapshot.tabsFile.tabs) {
      recordRuntimeActiveTurn(tab.id, snapshot.runtimeByChatId[tab.id]);
    }
    for (const [chatId, runtime] of Object.entries(snapshot.runtimeByChatId)) {
      recordRuntimeActiveTurn(chatId, runtime);
    }
  }

  function isScopeDeclaredOnDevice(
    device: HeldDevice,
    localProjectId: string,
    localWorktreeId: string,
  ): boolean {
    return device.declaredScopes.some(
      (scope) =>
        scope.projectId === localProjectId &&
        scope.worktreeId === localWorktreeId,
    );
  }

  function qualifiedScopesForDevice(device: HeldDevice): ChatGetStateRequest[] {
    return device.declaredScopes.map((scope) => ({
      projectId: qualifyPairedId(device.deviceId, scope.projectId),
      worktreeId: qualifyPairedId(device.deviceId, scope.worktreeId),
    }));
  }

  function failedOpenScopes(deviceId: string): ChatGetStateRequest[] {
    return failedOpenScopesByDevice.get(deviceId) ?? [];
  }

  function rememberFailedOpenScope(
    deviceId: string,
    scope: ChatGetStateRequest,
  ): void {
    const list = failedOpenScopes(deviceId);
    if (list.some((entry) => localScopeKey(entry) === localScopeKey(scope)))
      return;
    failedOpenScopesByDevice.set(deviceId, [...list, scope]);
  }

  function failedScopeGeneration(
    deviceId: string,
    scope: ChatGetStateRequest,
  ): string {
    const generation =
      failedScopeGenerations.get(`${deviceId}\0${localScopeKey(scope)}`) ?? 0;
    const endedEpoch = endedEpochByDevice.get(deviceId) ?? 0;
    return `${closeEpoch}:${endedEpoch}:${generation}`;
  }

  function dropFailedOpenScope(
    deviceId: string,
    scope: ChatGetStateRequest,
  ): void {
    const list = failedOpenScopes(deviceId).filter(
      (entry) => localScopeKey(entry) !== localScopeKey(scope),
    );
    if (list.length > 0) failedOpenScopesByDevice.set(deviceId, list);
    else failedOpenScopesByDevice.delete(deviceId);
  }

  /** Declared scopes, then failed open scopes, each once and qualified. */
  function recoveryScopesForDevice(device: HeldDevice): ChatGetStateRequest[] {
    const declared = new Set(device.declaredScopes.map(localScopeKey));
    return [
      ...qualifiedScopesForDevice(device),
      ...failedOpenScopes(device.deviceId)
        .filter((scope) => !declared.has(localScopeKey(scope)))
        .map((scope) => ({
          projectId: qualifyPairedId(device.deviceId, scope.projectId),
          worktreeId: qualifyPairedId(device.deviceId, scope.worktreeId),
        })),
    ];
  }

  async function fetchFencedPendingApprovals(
    device: HeldDevice,
  ): Promise<ApprovalRequestEvent[] | null> {
    if (
      device.disposed ||
      !hasCapability(device.state, 'approvals') ||
      device.declaredScopes.length === 0
    ) {
      return null;
    }
    // Fence live approval events while the snapshot read is in flight so an
    // older snapshot never hides a newer request or resurrects a settled one.
    const seq = ++device.approvalSyncSeq;
    const buffered: ApprovalDelta[] = [];
    device.activeApprovalSyncs.set(seq, buffered);
    try {
      const raw = await device.api.invoke(
        device.deviceId,
        'approval:pending-requests',
        [],
      );
      if (
        device.disposed ||
        device.approvalSyncSeq !== seq ||
        !Array.isArray(raw)
      ) {
        return null;
      }
      const allowedScopes = new Set(
        device.declaredScopes.map((scope) => localScopeKey(scope)),
      );
      const merged = new Map<string, ApprovalRequestEvent>();
      for (const item of raw) {
        if (!isApprovalRequestPayload(item)) continue;
        if (!allowedScopes.has(localScopeKey(item))) continue;
        try {
          const qualified = qualifyApprovalRequestEvent(device.deviceId, item);
          merged.set(qualified.requestId, qualified);
        } catch (error: unknown) {
          reportClientAppError(error);
        }
      }
      for (const delta of buffered) {
        if (delta.kind === 'request') {
          merged.set(delta.event.requestId, delta.event);
        } else {
          merged.delete(delta.requestId);
        }
      }
      const approvals = Array.from(merged.values());
      // Read again once the account is confirmed.
      if (accountUnconfirmed()) return null;
      // Commit inside the open fence before releasing it so no cancellation
      // arriving on a subsequent tick can be overwritten by this snapshot.
      options.onPendingApprovalsSnapshot?.(device.deviceId, approvals);
      return approvals;
    } finally {
      device.activeApprovalSyncs.delete(seq);
    }
  }

  function syncPendingApprovalsForDevice(device: HeldDevice): Promise<void> {
    return fetchFencedPendingApprovals(device)
      .then(() => undefined)
      .catch((error: unknown) => {
        reportClientAppError(error);
      });
  }

  function sendDeclaredScopesToDevice(device: HeldDevice): Promise<void> {
    if (device.disposed || device.state?.status !== 'connected') {
      return Promise.resolve();
    }
    const declaration: ChatStateScopesDeclaration = {
      kind: 'scopes',
      scopes: device.declaredScopes,
    };
    return device.api
      .invoke(device.deviceId, 'chat:set-state-scopes', [declaration])
      .then(() => undefined)
      .catch((error: unknown) => {
        reportClientAppError(error);
      });
  }

  function sendDeclaredInterestToDevice(device: HeldDevice): Promise<void> {
    if (
      device.disposed ||
      device.state?.status !== 'connected' ||
      device.declaredInterest === null
    ) {
      return Promise.resolve();
    }
    return device.api
      .invoke(device.deviceId, 'chat:set-interest', [device.declaredInterest])
      .then(() => undefined)
      .catch((error: unknown) => {
        reportClientAppError(error);
      });
  }

  function runReconnectRecovery(device: HeldDevice): void {
    if (device.disposed) return;
    if (device.reconnectInFlight) {
      device.reconnectQueued = true;
      return;
    }
    device.reconnectInFlight = true;
    device.wasDisconnected = false;
    void (async (): Promise<void> => {
      try {
        await sendDeclaredScopesToDevice(device);
        await sendDeclaredInterestToDevice(device);
        if (device.disposed) return;
        const scopes = recoveryScopesForDevice(device);
        if (scopes.length > 0) {
          options.onDeviceReconnected?.(device.deviceId, scopes);
        }
        await syncPendingApprovalsForDevice(device);
      } finally {
        device.reconnectInFlight = false;
        if (device.reconnectQueued && !device.disposed) {
          device.reconnectQueued = false;
          runReconnectRecovery(device);
        } else {
          // A failed scope forgotten during the recovery skipped this check.
          maybeReleaseIdleDevice(device);
        }
      }
    })();
  }

  function handleStateChanged(
    deviceId: string,
    state: PairedComputerState,
  ): void {
    const device = heldDevices.get(deviceId);
    if (!device || device.disposed) return;
    const previousStatus = device.state?.status;
    device.state = state;
    options.onConnectionState?.(deviceId, state);

    if (state.status === 'connected') {
      remoteControlOffDevices.delete(deviceId);
      endedDevices.delete(deviceId);
      const reconnecting =
        device.everConnected &&
        (device.wasDisconnected || previousStatus !== 'connected');
      device.everConnected = true;
      if (reconnecting || failedOpenScopes(deviceId).length > 0) {
        runReconnectRecovery(device);
      } else {
        void sendDeclaredScopesToDevice(device);
        void sendDeclaredInterestToDevice(device);
        void syncPendingApprovalsForDevice(device);
      }
      return;
    }

    if (device.everConnected) {
      device.wasDisconnected = true;
    }
    if (isPairedSessionOver(state)) {
      if (state.reason === 'remote-control-off') {
        remoteControlOffDevices.add(deviceId);
        endedDevices.delete(deviceId);
      } else if (state.reason === 'ended') {
        endedDevices.add(deviceId);
        remoteControlOffDevices.delete(deviceId);
        // An ended session is over: its failed open scopes go with it.
        failedOpenScopesByDevice.delete(deviceId);
        endedEpochByDevice.set(
          deviceId,
          (endedEpochByDevice.get(deviceId) ?? 0) + 1,
        );
      } else {
        remoteControlOffDevices.delete(deviceId);
        endedDevices.delete(deviceId);
      }
      releaseDeviceHold(deviceId, { keepConnectionState: true });
    }
  }

  function handleUpdate(deviceId: string, update: PairedComputerUpdate): void {
    const device = heldDevices.get(deviceId);
    if (!device || device.disposed) return;

    // Held, not applied, while the signed-in account is unconfirmed: a
    // confirmed same account replays them, another account drops them.
    if (update.type !== 'reconnected' && accountUnconfirmed()) {
      // Only a push this window could apply is held: one naming a scope
      // must name a declared one, as it must when applied.
      const payload: unknown = update.args[0];
      if (
        isRecord(payload) &&
        typeof payload.projectId === 'string' &&
        typeof payload.worktreeId === 'string' &&
        !isScopeDeclaredOnDevice(device, payload.projectId, payload.worktreeId)
      )
        return;
      const chars = JSON.stringify(update.args).length;
      heldUpdates.push({ deviceId, update, chars });
      heldChars += chars;
      // Past either bound the oldest go, and their scopes are read again on
      // release, as are approvals.
      while (
        heldUpdates.length > MAX_HELD_UPDATES ||
        heldChars > maxHeldChars
      ) {
        const dropped = heldUpdates.shift();
        if (!dropped) break;
        heldChars -= dropped.chars;
        recordDroppedHeldScope(dropped.deviceId, dropped.update);
      }
      return;
    }

    if (update.type === 'reconnected') {
      device.everConnected = true;
      options.onDeviceReconnectEpoch?.(deviceId);
      runReconnectRecovery(device);
      return;
    }

    const payload = update.args[0];
    try {
      switch (update.channel) {
        case 'chat:state-changed': {
          if (!isChatStateChangedPayload(payload)) return;
          if (
            !isScopeDeclaredOnDevice(
              device,
              payload.projectId,
              payload.worktreeId,
            )
          ) {
            return;
          }
          const qualified = qualifyChatStateChangedEvent(deviceId, payload);
          const scopeKey = `${qualified.projectId}/${qualified.worktreeId}`;
          const previousRevision = scopeRevisionByKey.get(scopeKey) ?? -1;
          if (qualified.revision >= previousRevision) {
            scopeRevisionByKey.set(scopeKey, qualified.revision);
            for (const change of qualified.changes) {
              if (change.type === 'runtime.patched') {
                recordRuntimeActiveTurn(change.chatId, change.runtime);
              } else if (change.type === 'tab.removed') {
                canonicalActiveTurnByChat.delete(change.tabId);
                optimisticActiveTurnByChat.delete(change.tabId);
              }
            }
          }
          for (const listener of stateChangedListeners) listener(qualified);
          return;
        }
        case 'chat:event': {
          if (!isChatEventPayload(payload)) return;
          if (
            !isScopeDeclaredOnDevice(
              device,
              payload.projectId,
              payload.worktreeId,
            )
          ) {
            return;
          }
          const qualified = qualifyChatEvent(deviceId, payload);
          for (const listener of chatEventListeners) listener(qualified);
          return;
        }
        case 'chat:queue-updated': {
          if (!isChatQueueUpdatedPayload(payload)) return;
          if (
            !isScopeDeclaredOnDevice(
              device,
              payload.projectId,
              payload.worktreeId,
            )
          ) {
            return;
          }
          const qualified = qualifyQueueUpdatedEvent(deviceId, payload);
          for (const listener of queueUpdatedListeners) listener(qualified);
          return;
        }
        case 'approval:request': {
          if (!isApprovalRequestPayload(payload)) return;
          if (
            !isScopeDeclaredOnDevice(
              device,
              payload.projectId,
              payload.worktreeId,
            )
          ) {
            return;
          }
          const qualified = qualifyApprovalRequestEvent(deviceId, payload);
          for (const queue of device.activeApprovalSyncs.values()) {
            queue.push({ kind: 'request', event: qualified });
          }
          for (const listener of approvalRequestListeners) listener(qualified);
          return;
        }
        case 'approval:cancelled': {
          if (!isApprovalCancelledPayload(payload)) return;
          const qualified = qualifyApprovalCancelledEvent(deviceId, payload);
          for (const queue of device.activeApprovalSyncs.values()) {
            queue.push({ kind: 'remove', requestId: qualified.requestId });
          }
          for (const listener of approvalCancelledListeners)
            listener(qualified);
          return;
        }
        case 'activity:live-bg-tasks-changed': {
          // Only for a task in a scope this window declared, and validated.
          const state = pairedLiveChatState(payload);
          if (
            state === null ||
            !isRecord(payload) ||
            typeof payload.projectId !== 'string' ||
            typeof payload.worktreeId !== 'string' ||
            typeof payload.chatId !== 'string' ||
            !isPairedLocalChatId(payload.chatId) ||
            !isScopeDeclaredOnDevice(
              device,
              payload.projectId,
              payload.worktreeId,
            )
          )
            return;
          const event: LiveBgTasksPush = {
            projectId: qualifyPairedId(deviceId, payload.projectId),
            worktreeId: qualifyPairedId(deviceId, payload.worktreeId),
            chatId: qualifyPairedId(deviceId, payload.chatId),
            ...state,
          };
          for (const listener of liveTasksPushListeners) listener(event);
          return;
        }
        case 'worktree-summary:updated':
        case 'worktree-summary:generating': {
          // Only for a task in a scope this window declared, and validated.
          if (
            !isRecord(payload) ||
            typeof payload.projectId !== 'string' ||
            typeof payload.worktreeId !== 'string' ||
            !isScopeDeclaredOnDevice(
              device,
              payload.projectId,
              payload.worktreeId,
            )
          )
            return;
          const scope = {
            projectId: qualifyPairedId(deviceId, payload.projectId),
            worktreeId: qualifyPairedId(deviceId, payload.worktreeId),
          };
          const summary = pairedWorktreeSummary(payload.summary);
          const push: PairedSummaryPush | null =
            update.channel === 'worktree-summary:generating'
              ? typeof payload.generating === 'boolean'
                ? {
                    kind: 'generating',
                    ...scope,
                    generating: payload.generating,
                  }
                : null
              : summary === null
                ? null
                : { kind: 'summary', ...scope, summary };
          if (push !== null)
            for (const listener of summaryPushListeners) listener(push);
          return;
        }
        case 'github:pr-status-event': {
          // Only for a task in a scope this window declared, and validated
          // (CAN-7778).
          if (
            !isRecord(payload) ||
            typeof payload.projectId !== 'string' ||
            typeof payload.worktreeId !== 'string' ||
            !isScopeDeclaredOnDevice(
              device,
              payload.projectId,
              payload.worktreeId,
            )
          )
            return;
          const status = pairedWorktreePrStatus(payload.status);
          if (status === undefined) return;
          const push: PairedPrStatusPush = {
            projectId: qualifyPairedId(deviceId, payload.projectId),
            worktreeId: qualifyPairedId(deviceId, payload.worktreeId),
            status,
          };
          for (const listener of prStatusPushListeners) listener(push);
          return;
        }
        case 'tracked-plans:updated': {
          // Only for a task in a scope this window declared.
          if (
            !isRecord(payload) ||
            typeof payload.projectId !== 'string' ||
            typeof payload.worktreeId !== 'string' ||
            !isScopeDeclaredOnDevice(
              device,
              payload.projectId,
              payload.worktreeId,
            )
          )
            return;
          const push: PairedPlansPush = {
            projectId: qualifyPairedId(deviceId, payload.projectId),
            worktreeId: qualifyPairedId(deviceId, payload.worktreeId),
          };
          for (const listener of plansPushListeners) listener(push);
          return;
        }
        case 'approval:auto-resolved': {
          if (!isApprovalAutoResolvedPayload(payload)) return;
          if (
            !isScopeDeclaredOnDevice(
              device,
              payload.projectId,
              payload.worktreeId,
            )
          ) {
            return;
          }
          const qualified = qualifyApprovalAutoResolvedEvent(deviceId, payload);
          for (const queue of device.activeApprovalSyncs.values()) {
            queue.push({ kind: 'remove', requestId: qualified.requestId });
          }
          for (const listener of approvalAutoResolvedListeners) {
            listener(qualified);
          }
          return;
        }
      }
    } catch (error: unknown) {
      // Drop spoofed or malformed payloads (e.g. already-qualified cross-device IDs).
      reportClientAppError(error);
    }
  }

  function releaseDeviceHold(
    deviceId: string,
    opts: { readonly keepConnectionState?: boolean } = {},
  ): void {
    const device = heldDevices.get(deviceId);
    if (!device) return;
    heldDevices.delete(deviceId);
    device.disposed = true;
    device.unsubscribeStateChanged();
    device.unsubscribeUpdate();
    if (device.holdId !== null) {
      const holdId = device.holdId;
      device.holdId = null;
      void device.api.release(holdId).catch((error: unknown) => {
        reportClientAppError(error);
      });
    }
    if (!opts.keepConnectionState) {
      options.onConnectionCleared?.(deviceId);
    }
    options.onModelCatalogCleared?.(deviceId);
  }

  function maybeReleaseIdleDevice(device: HeldDevice): void {
    if (
      device.disposed ||
      device.activeCalls > 0 ||
      device.declaredScopes.length > 0 ||
      hasAnyInterest(device.declaredInterest) ||
      failedOpenScopes(device.deviceId).length > 0
    ) {
      return;
    }
    releaseDeviceHold(device.deviceId);
  }

  function ensureHeld(deviceId: string): HeldDevice {
    const api = requireApi();
    const existing = heldDevices.get(deviceId);
    if (existing && !existing.disposed && existing.api === api) {
      return existing;
    }
    if (existing) {
      releaseDeviceHold(deviceId);
    }

    // Subscribe BEFORE holding so no state change or push is missed.
    const unsubscribeStateChanged = api.onStateChanged(deviceId, (state) => {
      handleStateChanged(deviceId, state);
    });
    const unsubscribeUpdate = api.onUpdate(deviceId, (update) => {
      handleUpdate(deviceId, update);
    });

    let resolveInitial!: (state: PairedComputerState) => void;
    let rejectInitial!: (error: unknown) => void;
    const holdPromise = new Promise<PairedComputerState>((resolve, reject) => {
      resolveInitial = resolve;
      rejectInitial = reject;
    });
    void holdPromise.catch((error: unknown) => {
      reportClientAppError(error);
    });

    const persistedScopes = declaredScopesByDevice.get(deviceId) ?? [];
    const persistedInterest = declaredInterestByDevice.get(deviceId) ?? null;
    const reholding = everHeldDevices.has(deviceId);
    everHeldDevices.add(deviceId);

    const device: HeldDevice = {
      deviceId,
      api,
      unsubscribeStateChanged,
      unsubscribeUpdate,
      holdId: null,
      state: null,
      everConnected: reholding,
      wasDisconnected: reholding,
      disposed: false,
      activeCalls: 0,
      holdPromise,
      declaredScopes: [...persistedScopes],
      declaredInterest: persistedInterest,
      reconnectInFlight: false,
      reconnectQueued: false,
      approvalSyncSeq: 0,
      activeApprovalSyncs: new Map(),
    };
    heldDevices.set(deviceId, device);

    api
      .hold(deviceId)
      .then((result) => {
        if (device.disposed) {
          void api.release(result.holdId).catch((error: unknown) => {
            reportClientAppError(error);
          });
          resolveInitial(result.state);
          return;
        }
        device.holdId = result.holdId;
        reopeningDevices.delete(deviceId);
        if (device.state === null) {
          handleStateChanged(deviceId, result.state);
        }
        resolveInitial(device.state ?? result.state);
      })
      .catch((error: unknown) => {
        reportClientAppError(error);
        if (heldDevices.get(deviceId) === device) {
          heldDevices.delete(deviceId);
          device.disposed = true;
          device.unsubscribeStateChanged();
          device.unsubscribeUpdate();
        }
        if (reopeningDevices.delete(deviceId)) endedDevices.add(deviceId);
        rejectInitial(error);
      });

    return device;
  }

  async function withHeldDevice<T>(
    deviceId: string,
    requiredCapability: string,
    action: (device: HeldDevice) => Promise<T>,
  ): Promise<T> {
    // A session the host ended stays ended until the person reopens it.
    if (endedDevices.has(deviceId))
      throw pairedComputerUnavailable('Paired computer chats');
    const device = ensureHeld(deviceId);
    device.activeCalls += 1;
    try {
      const state = await device.holdPromise;
      if (device.disposed) {
        throw pairedComputerUnavailable('Paired computer chats');
      }
      const effectiveState = device.state ?? state;
      if (
        effectiveState.status === 'connected' &&
        !effectiveState.capabilities.includes(requiredCapability)
      ) {
        throw pairedComputerUnavailable(
          `Paired computer ${requiredCapability}`,
        );
      }
      return await action(device);
    } finally {
      device.activeCalls -= 1;
      maybeReleaseIdleDevice(device);
    }
  }

  /**
   * The one way this backend changes anything on a paired computer: sends,
   * commands and Stop. The fence is captured at the call and checked after
   * the hold is in, right before the call goes out, so nothing started
   * under one account or pairing reaches the computer after it changed.
   */
  /** A send that would start a turn, from its press until its call settles. */
  interface WaitingSend {
    stopped: boolean;
    /** Its call has gone to the paired computer, so only a cancel stops it. */
    dispatched: boolean;
    readonly needsPersistentEffort: boolean;
  }
  /** Sends held for the account check, by chat, until they go or drop. */
  const sendsWaitingByChat = new Map<string, WaitingSend>();

  /**
   * What a call does while the account is unconfirmed: a send waits for the
   * check, a Stop goes, and an acknowledgement is dropped, since the next
   * view sends it again (CAN-7866).
   */
  type WhileUnconfirmed = 'wait' | 'send' | 'drop';

  function dispatchToDevice<T>(
    fence: PairedFenceToken,
    deviceId: string,
    requiredCapability: string,
    channel: string,
    args: unknown[],
    isValid: (value: unknown) => value is T,
    whileUnconfirmed: WhileUnconfirmed = 'wait',
    waiting?: WaitingSend,
  ): Promise<T> {
    return withHeldDevice(deviceId, requiredCapability, async (device) => {
      // The fence of the person's own Send or Stop, never one read later.
      if (fence.deviceId !== deviceId || !fence.isCurrent())
        throw pairedComputerUnavailable('Paired computer chats');
      if (whileUnconfirmed === 'drop' && accountUnconfirmed())
        throw new PairedReadStateDroppedError();
      // Nothing written goes out while the account is being confirmed: it
      // waits for the check, then goes only if its token still holds. A
      // switch, a sign-out or an unpair meanwhile drops it; a check that
      // doesn't settle in time drops it too.
      if (whileUnconfirmed === 'wait' && accountUnconfirmed()) {
        const settled = (await options.waitForAccountSettled?.()) ?? false;
        if (!fence.isCurrent())
          throw pairedComputerUnavailable('Paired computer chats');
        // Stop pressed while it waited: it never goes out, and its Stop's
        // rollback runs even when the check also timed out.
        if (waiting?.stopped === true) throw new PairedSendStoppedError();
        if (!settled) throw new PairedAccountCheckTimeoutError();
      }
      if (waiting !== undefined) {
        if (
          device.state?.status !== 'connected' ||
          device.state.codexPersistentEffort !== true
        ) {
          const target = inheritedPersistentPromptTarget(args[0]);
          let refused = waiting.needsPersistentEffort;
          if (target) {
            const { projectId, worktreeId, chatId } = target;
            const snapshot = await invokeDevice(
              device.api,
              deviceId,
              'chat:get-state',
              [{ projectId, worktreeId }],
              isChatStateSnapshotPayload,
            );
            if (!fence.isCurrent() || accountUnconfirmed())
              throw pairedComputerUnavailable('Paired computer chats');
            if (waiting.stopped) throw new PairedSendStoppedError();
            refused = chatStateUsesCodex(snapshot, chatId);
          }
          if (refused)
            throw new Error(
              'Update the paired computer to use Persistent effort.',
            );
        }
        waiting.dispatched = true;
      }
      return invokeDevice(device.api, deviceId, channel, args, isValid);
    });
  }

  function addListener<T>(set: Set<T>, cb: T): () => void {
    set.add(cb);
    return (): void => {
      set.delete(cb);
    };
  }

  async function sendWithFence(
    fence: PairedFenceToken,
    req: ChatSendMessageRequest,
  ): Promise<ChatSendMessageResult> {
    const target = parsePairedDeviceTarget(req);
    if (
      (req.attachmentPaths !== undefined && req.attachmentPaths.length > 0) ||
      (req.fileReferences !== undefined && req.fileReferences.length > 0)
    ) {
      throw pairedComputerUnavailable('Attachments and file references');
    }
    const envelope = buildOneWindowSendCommandEnvelope({
      target,
      text: req.text,
      userMessageId: req.userMessageId,
      ...(req.sendWhileRunning === undefined
        ? {}
        : { sendWhileRunning: req.sendWhileRunning }),
      ...(req.steerTurnId === undefined
        ? {}
        : { steerTurnId: req.steerTurnId }),
    });
    const storeRuntime = options.getRevisionedRuntime?.({
      projectId: req.projectId,
      worktreeId: req.worktreeId,
      chatId: req.chatId,
    });
    const alreadyActive =
      (storeRuntime !== undefined &&
        ACTIVE_TURN_STATUSES.has(storeRuntime.status)) ||
      canonicalActiveTurnByChat.has(req.chatId) ||
      optimisticActiveTurnByChat.has(req.chatId);
    const seededOptimisticTurn = !alreadyActive;
    if (seededOptimisticTurn) {
      optimisticActiveTurnByChat.set(
        req.chatId,
        envelope.command.userMessageId,
      );
    }
    // A send that would start a turn, waiting for the account check, is
    // stopped here, not on the paired computer, which hasn't seen it yet. A
    // follow-up behind a running turn leaves Stop to that turn.
    // The wire envelope is text-only, but the composer's request still
    // knows its route when it asks this window to send.
    const waiting: WaitingSend = {
      stopped: false,
      dispatched: false,
      needsPersistentEffort: requestsCodexPersistentEffort(
        IPC_CHANNELS.chatSendMessage,
        req,
      ),
    };
    if (seededOptimisticTurn) sendsWaitingByChat.set(req.chatId, waiting);
    try {
      const result = await dispatchToDevice(
        fence,
        target.deviceId,
        'send',
        'chat:command',
        [envelope],
        isChatCommandResultPayload,
        'wait',
        waiting,
      );
      return translateSendCommandResult(result);
    } catch (error) {
      if (
        seededOptimisticTurn &&
        optimisticActiveTurnByChat.get(req.chatId) ===
          envelope.command.userMessageId
      ) {
        optimisticActiveTurnByChat.delete(req.chatId);
      }
      throw error;
    } finally {
      if (sendsWaitingByChat.get(req.chatId) === waiting)
        sendsWaitingByChat.delete(req.chatId);
    }
  }

  function changeModelWithFence(
    fence: PairedFenceToken,
    req: PairedChatModelChange,
  ): Promise<boolean> {
    const target = parsePairedDeviceTarget(req);
    const payload = buildOneWindowModelChangeRequest({
      target,
      model: req.model,
      ...(req.executionHarness === undefined
        ? {}
        : { executionHarness: req.executionHarness }),
      providerSwitchConfirmed: req.providerSwitchConfirmed,
    });
    return dispatchToDevice(
      fence,
      target.deviceId,
      'settings',
      'chat:model-change',
      [payload],
      isBooleanPayload,
    );
  }

  function respondApprovalWithFence(
    fence: PairedFenceToken,
    req: PairedApprovalResponse,
  ): Promise<boolean> {
    const target = parsePairedDeviceTarget(req);
    const payload = buildOneWindowApprovalResponse({
      target,
      requestId: req.requestId,
      decision: req.decision,
      policyRevision: req.policyRevision,
    });
    return dispatchToDevice(
      fence,
      target.deviceId,
      'answerApprovals',
      'approval:respond',
      [payload],
      isBooleanPayload,
    );
  }

  async function answerQuestionWithFence(
    fence: PairedFenceToken,
    req: PairedQuestionAnswer,
  ): Promise<void> {
    const target = parsePairedDeviceTarget(req);
    const result = await dispatchToDevice(
      fence,
      target.deviceId,
      'answerQuestions',
      'chat:command',
      [
        buildOneWindowAnswerQuestionEnvelope({
          target,
          questionId: req.questionId,
          answers: req.answers,
        }),
      ],
      isChatCommandResultPayload,
    );
    if (result.outcome === 'applied' || result.outcome === 'already_applied')
      return;
    if (result.outcome === 'rejected' && result.reason !== undefined)
      throw new PairedQuestionAnswerRefusedError(result.reason);
    throw new Error('Question answer was not accepted');
  }

  // The exact calls the one-window `queue` and `deliveryActions`
  // capabilities allow (CAN-8532).
  async function queueActionWithFence(
    fence: PairedFenceToken,
    req: PairedQueueActionRequest,
  ): Promise<void> {
    const { deviceId, projectId, worktreeId, chatId } =
      parsePairedDeviceTarget(req);
    const { action } = req;
    if (action.kind === 'cancel') {
      // Resolves only once applied; a refusal rejects with its reason.
      await dispatchToDevice(
        fence,
        deviceId,
        'queue',
        'chat:queue-cancel',
        [{ projectId, worktreeId, chatId, entryId: action.entryId }],
        (value: unknown): value is unknown => value == null,
      );
      return;
    }
    const command: ChatCommand =
      action.kind === 'delivery'
        ? {
            type: 'chat.input_delivery_action',
            chatId,
            rowId: action.rowId,
            rowRevision: action.rowRevision,
            action: action.action,
            ...(action.text !== undefined ? { text: action.text } : {}),
            ...(action.editToken !== undefined
              ? { editToken: action.editToken }
              : {}),
          }
        : action.kind === 'steer'
          ? {
              type: 'chat.steer_queued_message',
              chatId,
              queuedMessageId: action.entryId,
            }
          : action.kind === 'move'
            ? {
                type: 'chat.move_queued_message',
                chatId,
                queuedMessageId: action.entryId,
                beforeQueuedMessageId: action.beforeEntryId,
              }
            : action.kind === 'hold'
              ? {
                  type: 'chat.set_queued_message_edit_lock',
                  chatId,
                  queuedMessageId: action.entryId,
                  locked: action.locked,
                  ...(action.acquisitionId === undefined
                    ? {}
                    : { acquisitionId: action.acquisitionId }),
                }
              : action.kind === 'force'
                ? {
                    type: 'chat.force_queued_message',
                    chatId,
                    queuedMessageId: action.entryId,
                    ...(action.revision === undefined
                      ? {}
                      : { queuedMessageRevision: action.revision }),
                  }
                : {
                    type: 'chat.edit_queued_message',
                    chatId,
                    queuedMessageId: action.entryId,
                    text: action.text,
                    queuedMessageRevision: action.revision,
                  };
    const result = await dispatchToDevice(
      fence,
      deviceId,
      action.kind === 'delivery'
        ? action.editToken !== undefined
          ? 'deliveryEditTokens'
          : 'deliveryActions'
        : action.kind === 'hold' || action.kind === 'edit'
          ? 'queueEdit'
          : action.kind === 'force'
            ? 'queueRunNow'
            : 'queue',
      'chat:command',
      [
        {
          schemaVersion: 1,
          commandId: generateOneWindowId(),
          projectId,
          worktreeId,
          command,
        },
      ],
      isChatCommandResultPayload,
    );
    if (result.outcome !== 'applied' && result.outcome !== 'already_applied')
      throw new Error(
        result.reason ?? 'The queued message changed. Refresh and try again.',
      );
  }

  function setModeWithFence(
    fence: PairedFenceToken,
    req: PairedChatModeChange,
  ): Promise<ChatCommandResult> {
    const target = parsePairedDeviceTarget(req);
    return dispatchToDevice(
      fence,
      target.deviceId,
      'modes',
      'chat:command',
      [buildOneWindowModesPatchEnvelope({ target, setting: req.setting })],
      isChatCommandResultPayload,
    );
  }

  function setModelSelectionModeWithFence(
    fence: PairedFenceToken,
    req: PairedChatModelSelectionMode,
  ): Promise<ChatCommandResult> {
    const target = parsePairedDeviceTarget(req);
    return dispatchToDevice(
      fence,
      target.deviceId,
      'settings',
      'chat:command',
      [buildOneWindowModelSelectionPatchEnvelope({ target, mode: req.mode })],
      isChatCommandResultPayload,
    );
  }

  function setPluginSelectionsWithFence(
    fence: PairedFenceToken,
    req: PairedChatPluginSelectionsChange,
  ): Promise<ChatCommandResult> {
    const target = parsePairedDeviceTarget(req);
    const envelope = buildOneWindowPluginSelectionsPatchEnvelope({
      target,
      selections: req.selections,
    });
    if (envelope === null)
      return Promise.reject(
        new Error("These plugins can't be chosen from this window."),
      );
    return dispatchToDevice(
      fence,
      target.deviceId,
      'settings',
      'chat:command',
      [envelope],
      isChatCommandResultPayload,
    );
  }

  /**
   * The shared `resolvePlanExit` (the one web Remote Control runs), with its
   * read, plan write and chat commands bound to that computer under one
   * fence: an account change, a sign-out, an unpair or One Window turned
   * off between steps sends nothing further. Nothing goes through this
   * computer's own IPC.
   */
  function resolvePlanExitWithFence(
    fence: PairedFenceToken,
    req: PairedPlanApproval,
  ): Promise<ChatResolvePlanExitResult> {
    const target = parsePairedDeviceTarget(req);
    // An Antigravity plan's decision and write go only to a session whose
    // host takes its plan write (CAN-8904): one reconnected to an older host
    // would commit the decision and then refuse the write.
    let capability = 'planReview';
    // A refusal keeps the host's curated advice, which preload records for
    // the rejection, so a refused plan write reads as conflict, not as one
    // that may have applied (CAN-8569 part 3b-1).
    const call = <T>(
      channel: string,
      args: unknown[],
      decode: (value: unknown) => value is T,
    ): Promise<T> =>
      dispatchToDevice(
        fence,
        target.deviceId,
        capability,
        channel,
        args,
        decode,
      )
        .then((value) => {
          const tabs: unknown =
            channel === 'chat:get-state' &&
            isRecord(value) &&
            isRecord(value.tabsFile)
              ? value.tabsFile.tabs
              : undefined;
          const tab: unknown = Array.isArray(tabs)
            ? tabs.find(
                (entry: unknown) =>
                  isRecord(entry) && entry.id === target.chatId,
              )
            : undefined;
          if (
            isRecord(tab) &&
            isRecord(tab.pendingPlanExit) &&
            tab.pendingPlanExit.source === 'antigravity'
          )
            capability = 'planAntigravity';
          return value;
        })
        .catch((error: unknown) => {
          const operationFailure = resolveIpcOperationFailure(error);
          throw error instanceof Error && operationFailure
            ? Object.assign(error, { operationFailure })
            : error;
        });
    const notServed = (): never => {
      throw pairedComputerUnavailable('Paired plan approval');
    };
    const recovery = createChatRecoveryHandlers({
      channels: {
        invoke: (channel, decode, ...args) => call(channel, args, decode),
        invokeVoid: notServed,
        invokeWithInstallRefreshToken: notServed,
        listen: notServed,
      },
      now: () => new Date().toISOString(),
      chatCommand: async (scope, command) => {
        const commandId = crypto.randomUUID();
        const reply = await call(
          'chat:command',
          [{ schemaVersion: 1, commandId, ...scope, command }],
          isChatCommandResultPayload,
        );
        return { commandId, reply };
      },
    });
    // Its plan write pushes no tracked-plans:updated there, so once it
    // settles, applied or not, the task's plans are read again as that push
    // would: the plans only, so no Summary read still out is retired.
    return recovery
      .resolvePlanExit({
        projectId: target.projectId,
        worktreeId: target.worktreeId,
        chatId: target.chatId,
        approval: pairedPlanApprovalIds(target.deviceId, req.approval),
      })
      .finally(() => {
        deliverPairedPlansPush({
          projectId: qualifyPairedId(target.deviceId, target.projectId),
          worktreeId: qualifyPairedId(target.deviceId, target.worktreeId),
        });
      });
  }

  async function readPluginCatalog(
    projectId: string,
  ): Promise<RemoteControlPluginCatalog> {
    const project = parsePairedDeviceProject(projectId);
    return withHeldDevice(project.deviceId, 'pluginCatalog', async (device) => {
      const raw = await invokeDevice(
        device.api,
        project.deviceId,
        'plugin-catalog:list',
        [{ projectId: project.projectId }],
        isRecord,
      );
      return requireConfirmedAccount(pluginCatalogFromResult(raw));
    });
  }

  /**
   * One `activityReads` read of a task on its computer (CAN-7777): a reply
   * that another account, a sign-out or an unpairing overtook is retired,
   * even once the account is confirmed again, and a malformed one fails.
   */
  function readTaskActivity<T>(
    scope: PairedTaskScope,
    channel: string,
    parse: (
      deviceId: string,
      raw: unknown,
      task: PairedTaskScope,
    ) => { readonly value: T } | null,
  ): Promise<T> {
    const task = parsePairedDeviceScope(scope);
    const readFence = pairedReadFence();
    const deviceFence = pairedDeviceReadFence(task.deviceId);
    return withHeldDevice(task.deviceId, 'activityReads', async (device) => {
      const raw = await device.api.invoke(task.deviceId, channel, [
        { projectId: task.projectId, worktreeId: task.worktreeId },
      ]);
      if (
        pairedReadFence() !== readFence ||
        pairedDeviceReadFence(task.deviceId) !== deviceFence
      )
        throw pairedComputerUnavailable('Paired computer activity');
      const parsed = parse(task.deviceId, raw, task);
      if (parsed === null)
        throw new Error('Unexpected activity from paired computer.');
      return requireConfirmedAccount(parsed.value);
    });
  }

  function invokeTerminal(
    deviceId: string,
    channel: string,
    request: Readonly<Record<string, unknown>>,
    fence?: PairedFenceToken,
  ): Promise<unknown> {
    const readFence = pairedReadFence();
    const deviceFence = pairedDeviceReadFence(deviceId);
    return withHeldDevice(deviceId, 'terminal', async (device) => {
      // A change goes out only while its fence holds, the account is
      // confirmed and the computer is connected now: main never holds one
      // through a reconnect, when another account could be confirmed.
      if (
        fence !== undefined &&
        (fence.deviceId !== deviceId ||
          !fence.isCurrent() ||
          accountUnconfirmed() ||
          device.state?.status !== 'connected')
      )
        throw pairedComputerUnavailable('Paired computer terminal');
      const raw = await device.api.invoke(deviceId, channel, [request]);
      if (pairedDeviceReadFence(deviceId) !== deviceFence)
        throw pairedComputerUnavailable('Paired computer terminal');
      if (pairedReadFence() !== readFence) {
        // An account notice moved reads. A spawn keeps its shell once the
        // check confirms the same account under its own fence, rather than
        // leave it running there unseen (CAN-9439); anything else is dropped.
        const keep =
          channel === 'terminal:task-spawn' &&
          fence !== undefined &&
          ((await options.waitForAccountSettled?.()) ??
            !accountUnconfirmed()) &&
          fence.isCurrent() &&
          pairedDeviceReadFence(deviceId) === deviceFence;
        if (!keep) throw pairedComputerUnavailable('Paired computer terminal');
      }
      return requireConfirmedAccount(raw);
    });
  }

  function readLiveBackgroundTasks(
    scope: PairedTaskScope,
  ): Promise<LiveBgTasksRead> {
    return readTaskActivity(scope, 'activity:list-live-bg-tasks', (id, raw) => {
      const value = pairedLiveBgTasks(id, raw);
      return value === null ? null : { value };
    });
  }

  function refreshPullRequest(
    scope: PairedTaskScope,
    refresh: PairedPrRefresh,
  ): Promise<boolean> {
    const task = parsePairedDeviceScope(scope);
    // A refresh can make that computer poll and save, so it goes as a
    // fenced dispatch: it waits out a pending account check and goes only if
    // the pairing and account still hold.
    return dispatchToDevice(
      mintPairedFenceToken(task.deviceId),
      task.deviceId,
      'pullRequestReads',
      refresh.kind === 'refresh'
        ? IPC_CHANNELS.githubRequestRefresh
        : refresh.kind === 'fast'
          ? IPC_CHANNELS.githubRequestFastRefresh
          : IPC_CHANNELS.githubRequestKnownPrFastRefresh,
      [
        {
          projectId: task.projectId,
          worktreeId: task.worktreeId,
          ...(refresh.kind === 'fast' && refresh.skipIfFresh !== undefined
            ? { skipIfFresh: refresh.skipIfFresh }
            : {}),
        },
      ],
      (value): value is boolean | undefined =>
        value === undefined || typeof value === 'boolean',
    ).then((raw) => raw === true);
  }

  function refreshWorktreeSummary(scope: PairedTaskScope): Promise<void> {
    const task = parsePairedDeviceScope(scope);
    // A model run on that computer's credits, so it goes as a fenced
    // dispatch, as its pull request refresh does: only while the pairing and
    // account still hold.
    return dispatchToDevice(
      mintPairedFenceToken(task.deviceId),
      task.deviceId,
      'summaryRefresh',
      IPC_CHANNELS.worktreeSummaryRefresh,
      [{ projectId: task.projectId, worktreeId: task.worktreeId }],
      (value): value is undefined => value === undefined,
    ).then(() => undefined);
  }

  function readWorktreeSummary(
    scope: PairedTaskScope,
  ): Promise<WorktreeSummaryData | null> {
    // A task with no summary yet reads as null.
    return readTaskActivity(scope, 'worktree-summary:load', (_id, raw) => {
      const value = raw === null ? null : pairedWorktreeSummary(raw);
      return raw !== null && value === null ? null : { value };
    });
  }

  function readTrackedPlans(
    scope: PairedTaskScope,
  ): Promise<TrackedPlanListWithSkippedResult> {
    return readTaskActivity(scope, 'tracked-plans:list', (id, raw, task) => {
      const value = pairedTrackedPlans(id, task, raw);
      return value === null ? null : { value };
    });
  }

  function readChatWorkflowRun(
    target: PairedChatTarget,
    runId: string,
  ): Promise<WorkflowRunState | null> {
    const chat = parsePairedDeviceTarget(target);
    const readFence = pairedReadFence();
    const deviceFence = pairedDeviceReadFence(chat.deviceId);
    return withHeldDevice(chat.deviceId, 'workflowRuns', async (device) => {
      const raw = await device.api.invoke(
        chat.deviceId,
        IPC_CHANNELS.activityReadChatWorkflowRun,
        [
          {
            projectId: chat.projectId,
            worktreeId: chat.worktreeId,
            chatId: chat.chatId,
            runId,
          },
        ],
      );
      if (
        pairedReadFence() !== readFence ||
        pairedDeviceReadFence(chat.deviceId) !== deviceFence
      )
        throw pairedComputerUnavailable('Paired computer workflow run');
      return requireConfirmedAccount(
        raw === null ? null : pairedWorkflowRun(raw),
      );
    });
  }

  /** Refused here, so the read resolves unavailable rather than failed. */
  function delegatePagesUnavailable(): Error & { readonly code: string } {
    return Object.assign(
      new Error("A paired computer delegate's transcript isn't available."),
      { code: CHANNEL_UNAVAILABLE_CODE },
    );
  }

  /**
   * A delegate page read's request with that computer's own ids: its scope,
   * chat and the delegation it names. An id of another computer, or an
   * archived container, is never sent.
   */
  function pairedDelegationPageRequest(value: unknown): {
    readonly deviceId: string;
    readonly request: Record<string, unknown>;
  } {
    const read = isRecord(value) ? value : {};
    const { target } = read;
    if (
      typeof read.projectId !== 'string' ||
      typeof read.worktreeId !== 'string' ||
      typeof read.chatId !== 'string' ||
      read.archivedContainerId !== undefined ||
      !isRecord(target) ||
      typeof target.delegationId !== 'string' ||
      target.chatId !== read.chatId
    )
      throw delegatePagesUnavailable();
    const chat = parsePairedDeviceTarget({
      projectId: read.projectId,
      worktreeId: read.worktreeId,
      chatId: read.chatId,
    });
    // A nested card names its delegate as that computer committed it.
    const delegate = pairedComputerAddress(target.delegationId);
    if (delegate !== null && delegate.deviceId !== chat.deviceId)
      throw delegatePagesUnavailable();
    return {
      deviceId: chat.deviceId,
      request: {
        ...read,
        projectId: chat.projectId,
        worktreeId: chat.worktreeId,
        chatId: chat.chatId,
        target: {
          ...target,
          chatId: chat.chatId,
          delegationId: delegate?.localId ?? target.delegationId,
        },
      },
    };
  }

  const delegationPageReads = createChannelTranscriptReadClient(
    {
      invoke: async <T>(
        channel: string,
        decode: (value: unknown) => value is T,
        ...args: unknown[]
      ): Promise<T> => {
        try {
          const { deviceId, request } = pairedDelegationPageRequest(args[0]);
          const readFence = pairedReadFence();
          const deviceFence = pairedDeviceReadFence(deviceId);
          return await withHeldDevice(
            deviceId,
            'delegationPages',
            async (device) => {
              let raw: unknown;
              try {
                raw = await device.api.invoke(deviceId, channel, [request]);
              } catch (error) {
                // Main refuses a read whose handshake ended without them,
                // and that refusal's code doesn't cross IPC.
                const { state } = device;
                if (
                  state?.status === 'connected' &&
                  !state.capabilities.includes('delegationPages')
                )
                  throw delegatePagesUnavailable();
                throw error;
              }
              if (
                pairedReadFence() !== readFence ||
                pairedDeviceReadFence(deviceId) !== deviceFence
              )
                throw delegatePagesUnavailable();
              const reply = requireConfirmedAccount(raw);
              if (!decode(reply)) throw new Error('Unexpected delegate page');
              return reply;
            },
          );
        } catch (error) {
          // Not announced there, or the session ended: the card says so.
          if (isRecord(error) && error.code === 'capability_unavailable')
            throw delegatePagesUnavailable();
          throw error;
        }
      },
    },
    () => ({ delegationBlockReads: true }),
  );

  function readChatWorkflowAgentTranscript(
    target: PairedChatTarget,
    runId: string,
    agentId: string,
  ): Promise<ActivityReadWorkflowAgentTranscriptResponse> {
    const chat = parsePairedDeviceTarget(target);
    const readFence = pairedReadFence();
    const deviceFence = pairedDeviceReadFence(chat.deviceId);
    return withHeldDevice(
      chat.deviceId,
      'workflowAgentTranscripts',
      async (device) => {
        const raw = await device.api.invoke(
          chat.deviceId,
          IPC_CHANNELS.activityReadChatWorkflowAgentTranscript,
          [
            {
              projectId: chat.projectId,
              worktreeId: chat.worktreeId,
              chatId: chat.chatId,
              runId,
              agentId,
            },
          ],
        );
        if (
          pairedReadFence() !== readFence ||
          pairedDeviceReadFence(chat.deviceId) !== deviceFence
        )
          throw pairedComputerUnavailable(
            "Paired computer workflow agent's transcript",
          );
        return requireConfirmedAccount(pairedWorkflowAgentTranscript(raw));
      },
    );
  }

  function readTaskOutput(
    target: PairedChatTarget,
    taskId: string,
  ): Promise<ActivityReadTaskOutputResponse> {
    const chat = parsePairedDeviceTarget(target);
    const readFence = pairedReadFence();
    const deviceFence = pairedDeviceReadFence(chat.deviceId);
    return withHeldDevice(chat.deviceId, 'backgroundOutput', async (device) => {
      const raw = await device.api.invoke(
        chat.deviceId,
        IPC_CHANNELS.activityReadTaskOutput,
        [
          {
            projectId: chat.projectId,
            worktreeId: chat.worktreeId,
            chatId: chat.chatId,
            taskId,
          },
        ],
      );
      if (
        pairedReadFence() !== readFence ||
        pairedDeviceReadFence(chat.deviceId) !== deviceFence
      )
        throw pairedComputerUnavailable('Paired computer background output');
      return requireConfirmedAccount(pairedTaskOutput(raw));
    });
  }

  function readToolOutput(
    target: PairedChatTarget,
    request: PairedToolOutputRead,
  ): Promise<{ text: string; nextOffset?: number; byteLength: number }> {
    const chat = parsePairedDeviceTarget(target);
    const readFence = pairedReadFence();
    const deviceFence = pairedDeviceReadFence(chat.deviceId);
    return withHeldDevice(chat.deviceId, 'toolOutput', async (device) => {
      let raw: unknown;
      try {
        raw = await device.api.invoke(
          chat.deviceId,
          IPC_CHANNELS.chatReadToolOutput,
          [
            {
              projectId: chat.projectId,
              worktreeId: chat.worktreeId,
              chatId: chat.chatId,
              ...request,
            },
          ],
        );
      } catch (error) {
        // A read this side stopped waiting for, such as on its deadline,
        // stops there too rather than holding the chat's turn.
        cancelToolOutput(target, request.requestId);
        throw error;
      }
      if (
        pairedReadFence() !== readFence ||
        pairedDeviceReadFence(chat.deviceId) !== deviceFence ||
        !isRecord(raw) ||
        typeof raw.text !== 'string' ||
        // The host decodes at most the bytes asked for (CAN-9785).
        raw.text.length > request.limit ||
        !isByteCount(raw.byteLength) ||
        (raw.nextOffset !== undefined &&
          (!isByteCount(raw.nextOffset) || raw.nextOffset <= request.offset))
      )
        throw pairedComputerUnavailable('Paired computer tool output');
      return requireConfirmedAccount({
        text: raw.text,
        byteLength: raw.byteLength,
        ...(raw.nextOffset !== undefined ? { nextOffset: raw.nextOffset } : {}),
      });
    });
  }

  function readVisual(
    target: PairedChatTarget,
    request: PairedVisualRead,
  ): Promise<ChatVisualReadResult> {
    const chat = parsePairedDeviceTarget(target);
    const readFence = pairedReadFence();
    const deviceFence = pairedDeviceReadFence(chat.deviceId);
    return withHeldDevice(chat.deviceId, 'chatVisuals', async (device) => {
      const raw = await device.api.invoke(
        chat.deviceId,
        IPC_CHANNELS.chatReadVisual,
        [
          {
            projectId: chat.projectId,
            worktreeId: chat.worktreeId,
            chatId: chat.chatId,
            ...request,
          },
        ],
      );
      const reply = CoreChatVisualReadResultSchema.safeParse(raw);
      if (
        pairedReadFence() !== readFence ||
        pairedDeviceReadFence(chat.deviceId) !== deviceFence ||
        !reply.success ||
        reply.data.length > request.limit
      )
        throw pairedComputerUnavailable('Paired computer chat visual');
      return requireConfirmedAccount(reply.data);
    });
  }

  function readImageBlock(
    target: PairedChatTarget,
    messageId: string,
    blockOrdinal: number,
  ): Promise<string | null | typeof PAIRED_IMAGE_BUSY> {
    const chat = parsePairedDeviceTarget(target);
    const readFence = pairedReadFence();
    const deviceFence = pairedDeviceReadFence(chat.deviceId);
    return withHeldDevice(chat.deviceId, 'images', async (device) => {
      const raw: unknown = await device.api.invoke(
        chat.deviceId,
        IPC_CHANNELS.chatReadImageBlock,
        [
          {
            projectId: chat.projectId,
            worktreeId: chat.worktreeId,
            chatId: chat.chatId,
            messageId,
            blockOrdinal,
          },
        ],
      );
      if (
        pairedReadFence() !== readFence ||
        pairedDeviceReadFence(chat.deviceId) !== deviceFence
      )
        throw pairedComputerUnavailable('Paired computer image');
      // The image block checks the data URL before it shows it.
      if (isRecord(raw) && raw.busy === true) return PAIRED_IMAGE_BUSY;
      return requireConfirmedAccount(
        isRecord(raw) &&
          typeof raw.dataUrl === 'string' &&
          raw.dataUrl.length <= PAIRED_IMAGE_DATA_URL_LIMIT
          ? raw.dataUrl
          : null,
      );
    });
  }

  function cancelToolOutput(
    target: { readonly projectId: string },
    requestId: string,
  ): void {
    const { deviceId } = parsePairedDeviceProject(target.projectId);
    void withHeldDevice(deviceId, 'toolOutput', (device) =>
      device.api.invoke(deviceId, IPC_CHANNELS.chatCancelToolOutput, [
        { requestId },
      ]),
    ).catch((error: unknown) => {
      // A cancel only stops a read early; the read settles either way.
      reportClientAppError(error, { source: 'chat_tool_output.paired_cancel' });
    });
  }

  async function readPluginSelections(req: {
    readonly projectId: string;
    readonly worktreeId: string;
    readonly chatId: string;
  }): Promise<RemoteControlChatTabPluginSelections> {
    const target = parsePairedDeviceTarget(req);
    return withHeldDevice(target.deviceId, 'chats', async (device) => {
      const raw = await invokeDevice(
        device.api,
        target.deviceId,
        'chat:get-state',
        [{ projectId: target.projectId, worktreeId: target.worktreeId }],
        isChatStateSnapshotPayload,
      );
      const tab = raw.tabsFile.tabs.find((entry) => entry.id === target.chatId);
      const selections =
        tab === undefined ? null : pairedPluginSelections(tab.pluginSelections);
      if (selections === null)
        throw new Error("That computer's plugin selections couldn't be read.");
      return requireConfirmedAccount(selections);
    });
  }

  async function cancelWithFence(
    fence: PairedFenceToken,
    req: ChatBackendCancelRequest,
  ): Promise<ChatBackendCancelResult> {
    const target = parsePairedDeviceTarget(req);
    const waitingSend = sendsWaitingByChat.get(req.chatId);
    // Only a send still waiting for the account check is stopped here; one
    // already sent is cancelled on the paired computer like any turn.
    if (
      waitingSend !== undefined &&
      !waitingSend.dispatched &&
      options.isAccountUnconfirmed?.() === true
    ) {
      waitingSend.stopped = true;
      return { outcome: 'stop_requested' };
    }
    const storeRuntime = options.getRevisionedRuntime?.({
      projectId: req.projectId,
      worktreeId: req.worktreeId,
      chatId: req.chatId,
    });
    const expectedUserMessageId =
      storeRuntime !== undefined
        ? ACTIVE_TURN_STATUSES.has(storeRuntime.status)
          ? storeRuntime.activeTurn?.userMessageId
          : optimisticActiveTurnByChat.get(req.chatId)
        : (canonicalActiveTurnByChat.get(req.chatId) ??
          optimisticActiveTurnByChat.get(req.chatId));
    if (
      expectedUserMessageId === undefined ||
      expectedUserMessageId.length === 0
    ) {
      return { outcome: 'turn_not_active' };
    }
    const payload = buildOneWindowCancelRequest({
      target,
      expectedUserMessageId,
    });
    return dispatchToDevice(
      fence,
      target.deviceId,
      'send',
      'chat:cancel',
      [payload],
      isChatCancelResultPayload,
      'send',
    );
  }

  function createChatWithFence(
    fence: PairedFenceToken,
    req: PairedChatCreate,
  ): Promise<ChatCommandResult> {
    const target = parsePairedDeviceTarget(req);
    return dispatchToDevice(
      fence,
      target.deviceId,
      'createChat',
      'chat:command',
      [buildOneWindowCreateChatEnvelope(target)],
      isChatCommandResultPayload,
    );
  }

  async function acknowledgeReadStateWithFence(
    fence: PairedFenceToken,
    req: PairedReadStateRequest,
  ): Promise<PairedReadStateOutcome> {
    const target = parsePairedDeviceTarget(req);
    const { outcome } = await dispatchReadState(fence, target.deviceId, () =>
      buildOneWindowReadStateCommandEnvelope({
        target,
        type: req.type,
        attentionVersion: req.attentionVersion,
        transcriptRevision: req.transcriptRevision,
      }),
    );
    return outcome;
  }

  function markUnreadWithFence(
    fence: PairedFenceToken,
    req: PairedMarkUnreadRequest,
  ): Promise<PairedReadStateResult> {
    const target = parsePairedDeviceTarget(req);
    return dispatchReadState(fence, target.deviceId, () =>
      buildOneWindowMarkUnreadCommandEnvelope(target),
    );
  }

  async function dispatchReadState(
    fence: PairedFenceToken,
    deviceId: string,
    build: () => ChatCommandEnvelope,
  ): Promise<PairedReadStateResult> {
    // Only a computer that announces read state hears it; another keeps its
    // marker, as it did before this window could change it.
    if (!hasCapability(heldDevices.get(deviceId)?.state ?? null, 'readState'))
      return { outcome: 'unavailable' };
    const envelope = build();
    try {
      const result = await dispatchToDevice(
        fence,
        deviceId,
        'readState',
        'chat:command',
        [envelope],
        isChatCommandResultPayload,
        'drop',
      );
      if (result.outcome === 'applied' || result.outcome === 'already_applied')
        return { outcome: 'applied', revision: result.revision };
      return {
        outcome: result.outcome === 'conflict' ? 'conflict' : 'refused',
      };
    } catch (error) {
      if (error instanceof PairedReadStateDroppedError)
        return { outcome: 'dropped' };
      if (isCapabilityUnavailable(error)) return { outcome: 'unavailable' };
      throw error;
    }
  }

  const chat: ChatBackendChatApi = {
    getState: async (req: ChatGetStateRequest): Promise<ChatStateSnapshot> => {
      const scope = parsePairedDeviceScope(req);
      const local = {
        projectId: scope.projectId,
        worktreeId: scope.worktreeId,
      };
      const firstLoad = options.isScopeLoading?.(req) === true;
      const generation = failedScopeGeneration(scope.deviceId, local);
      return withHeldDevice(scope.deviceId, 'chats', async (device) => {
        const raw = await invokeDevice(
          device.api,
          scope.deviceId,
          'chat:get-state',
          [{ projectId: scope.projectId, worktreeId: scope.worktreeId }],
          isChatStateSnapshotPayload,
        );
        if (
          raw.projectId !== scope.projectId ||
          raw.worktreeId !== scope.worktreeId
        ) {
          throw new Error(
            'Paired computer returned chat state for an unexpected scope.',
          );
        }
        const snapshot = qualifyChatStateSnapshot(scope.deviceId, raw);
        recordSnapshotRuntime(snapshot);
        void syncPendingApprovalsForDevice(device);
        return snapshot;
      }).then(
        (snapshot): ChatStateSnapshot => {
          dropFailedOpenScope(scope.deviceId, scope);
          return snapshot;
        },
        (error: unknown): never => {
          // A failed first load is recorded before the store drops the scope,
          // so the idle release keeps the hold and the next reconnect retries
          // it. A scope that closed while the read ran is not recorded.
          if (
            firstLoad &&
            options.isScopeLoading?.(req) === true &&
            failedScopeGeneration(scope.deviceId, local) === generation
          )
            rememberFailedOpenScope(scope.deviceId, local);
          throw error;
        },
      );
    },

    setStateScopes: async (
      declaration: ChatStateScopesDeclaration,
    ): Promise<void> => {
      const api = options.getApi();
      if (api === null) return;
      if (declaration.kind !== 'scopes') {
        // Never send `{ kind: 'all' }` to a paired computer: only explicitly
        // tracked scopes for that computer should be pushed over the tunnel.
        return;
      }
      const scopesByDevice = new Map<string, ChatGetStateRequest[]>();
      for (const scope of declaration.scopes) {
        const parsed = parsePairedDeviceScope(scope);
        const list = scopesByDevice.get(parsed.deviceId) ?? [];
        list.push({
          projectId: parsed.projectId,
          worktreeId: parsed.worktreeId,
        });
        scopesByDevice.set(parsed.deviceId, list);
      }

      for (const deviceId of Array.from(declaredScopesByDevice.keys())) {
        if (!scopesByDevice.has(deviceId)) {
          declaredScopesByDevice.delete(deviceId);
          if (!hasAnyInterest(declaredInterestByDevice.get(deviceId) ?? null)) {
            everHeldDevices.delete(deviceId);
            remoteControlOffDevices.delete(deviceId);
            // A failed load drops its scope but its chat is still open, so
            // a session that ended stays ended (CAN-8757).
            if (!failedOpenScopesByDevice.has(deviceId))
              endedDevices.delete(deviceId);
          }
        }
      }

      const writes: Promise<void>[] = [];
      for (const [deviceId, scopes] of scopesByDevice) {
        const previousScopes = declaredScopesByDevice.get(deviceId) ?? [];
        const scopesChanged = !sameDeclaredScopes(previousScopes, scopes);
        declaredScopesByDevice.set(deviceId, [...scopes]);
        if (
          !heldDevices.has(deviceId) &&
          (endedDevices.has(deviceId) ||
            (remoteControlOffDevices.has(deviceId) && !scopesChanged))
        ) {
          continue;
        }
        const device = ensureHeld(deviceId);
        const changed = !sameDeclaredScopes(device.declaredScopes, scopes);
        device.declaredScopes = [...scopes];
        if (changed) {
          writes.push(sendDeclaredScopesToDevice(device));
        }
      }
      for (const device of Array.from(heldDevices.values())) {
        if (scopesByDevice.has(device.deviceId)) continue;
        if (device.declaredScopes.length > 0) {
          device.declaredScopes = [];
          writes.push(sendDeclaredScopesToDevice(device));
        }
        maybeReleaseIdleDevice(device);
      }
      await Promise.all(writes);
    },

    onStateChanged: (cb) => addListener(stateChangedListeners, cb),

    loadTabs: async (req: ChatLoadTabsRequest): Promise<ChatTabsFile> => {
      const scope = parsePairedDeviceScope(req);
      return withHeldDevice(scope.deviceId, 'chats', async (device) => {
        const raw = await invokeDevice(
          device.api,
          scope.deviceId,
          'chat:load-tabs',
          [{ projectId: scope.projectId, worktreeId: scope.worktreeId }],
          isChatTabsFilePayload,
        );
        return requireConfirmedAccount(qualifyTabsFile(scope.deviceId, raw));
      });
    },

    activeSessions: async (
      req: ChatLoadTabsRequest,
    ): Promise<ChatActiveSessions> => {
      const scope = parsePairedDeviceScope(req);
      return withHeldDevice(scope.deviceId, 'chats', async (device) => {
        const raw = await invokeDevice(
          device.api,
          scope.deviceId,
          'chat:active-sessions',
          [{ projectId: scope.projectId, worktreeId: scope.worktreeId }],
          isChatActiveSessionsPayload,
        );
        return requireConfirmedAccount(
          qualifyActiveSessions(scope.deviceId, raw),
        );
      });
    },

    getTranscriptPage: async (
      req: ChatTranscriptPageRequest,
    ): Promise<TranscriptPage> => {
      const target = parsePairedDeviceTarget(req);
      return withHeldDevice(target.deviceId, 'chats', async (device) => {
        const stripped = buildPairedTranscriptPageRequest(target, req);
        const page = await invokeDevice(
          device.api,
          target.deviceId,
          'chat:get-transcript-page',
          [stripped],
          isTranscriptPagePayload,
        );
        return requireConfirmedAccount(
          sanitizePairedTranscriptPage(target.deviceId, page),
        );
      });
    },

    getChatQueueSnapshot: async (req): Promise<ChatQueueUpdatedEvent[]> => {
      const scope = parsePairedDeviceScope(req);
      return withHeldDevice(scope.deviceId, 'chats', async (device) => {
        const raw = await device.api.invoke(
          scope.deviceId,
          'chat:queue-get-snapshot',
          [{ projectId: scope.projectId, worktreeId: scope.worktreeId }],
        );
        if (!Array.isArray(raw)) return [];
        const events: ChatQueueUpdatedEvent[] = [];
        for (const item of raw) {
          if (isChatQueueUpdatedPayload(item)) {
            events.push(qualifyQueueUpdatedEvent(scope.deviceId, item));
          }
        }
        return requireConfirmedAccount(events);
      });
    },

    command: (req: ChatCommandEnvelope): Promise<ChatCommandResult> =>
      Promise.resolve().then((): ChatCommandResult => {
        parsePairedDeviceScope(req);
        // Tab activation and reorder are window-local choices: they never cross
        // the tunnel or steal focus on the paired computer.
        if (
          req.command.type === 'chat.activate_tab' ||
          req.command.type === 'chat.reorder_tabs'
        ) {
          return {
            commandId: req.commandId,
            revision:
              scopeRevisionByKey.get(`${req.projectId}/${req.worktreeId}`) ?? 0,
            outcome: 'applied',
          };
        }
        // A send reaches a paired computer only through `dispatch`, with the
        // fence of the Send press that made it.
        throw pairedComputerUnavailable(req.command.type);
      }),

    sendMessage: refuse('Sends without a Send press'),
    cancel: refuse('Stop without a Stop press'),

    // Main owns no journal for paired computer scopes.
    flushScope: () => Promise.resolve(),
    onChatEvent: (cb) => addListener(chatEventListeners, cb),
    onChatQueueUpdated: (cb) => addListener(queueUpdatedListeners, cb),
    onTabDescriptionUpdated: noSubscription,

    // Unsupported members: every one fails closed with `capability_unavailable`.
    archiveTab: refuse('Archiving chats'),
    cancelDeferredToolsReload: refuse('Deferred tool reloads'),
    cancelTranscriptSearch: refuse('Transcript search'),
    cancelQueuedMessage: refuse('Cancelling queued messages'),
    changeModel: refuse('Changing the model'),
    editQueuedMessage: refuse('Editing queued messages'),
    forceQueuedMessage: refuse('Running queued messages early'),
    forkCodexThread: refuse('Forking chats'),
    forkOpenWorktreeTabs: refuse('Forking open tabs'),
    generateHandoffSummary: refuse('Handoff summaries'),
    loadArchives: refuse('Archived chats'),
    markAllArchivesRead: refuse('Archive read state'),
    markArchiveRead: refuse('Archive read state'),
    preparePlanFileSystemInstruction: refuse('Plan mode'),
    readArchive: refuse('Reading archived chats'),
    resetToPoint: refuse('Reset to point'),
    restoreArchive: refuse('Restoring archived chats'),
    resumeStoppedTurn: refuse('Resuming a stopped turn'),
    searchTranscript: refuse('Transcript search'),
    setQueuedHookChatInterfaceMode: refuse('Hook chats'),
    setQueuedMessageEditLock: refuse('Editing queued messages'),
    toggleCodexFastMode: refuse('Fast mode'),
    togglePlanMode: refuse('Plan mode'),
    toggleThinkingLevel: refuse('Thinking level'),
    updatePlugins: refuse('Plugin selections'),
  };

  const approvals: ChatBackendApprovalsApi = {
    getResolvedDefault: async (
      req: ApprovalResolvedDefaultRequest,
    ): Promise<ApprovalMode> => {
      const project = parsePairedDeviceProject(req.projectId);
      const stripped: ApprovalResolvedDefaultRequest = {
        projectId: project.projectId,
        ...(req.worktreeId !== undefined
          ? {
              worktreeId: parsePairedDeviceScope({
                projectId: req.projectId,
                worktreeId: req.worktreeId,
              }).worktreeId,
            }
          : {}),
      };
      return withHeldDevice(project.deviceId, 'composer', async (device) =>
        invokeDevice(
          device.api,
          project.deviceId,
          'approval:resolved-default',
          [stripped],
          isApprovalMode,
        ),
      );
    },

    pendingRequests: async (
      scope?: ChatBackendScope,
    ): Promise<ApprovalRequestEvent[]> => {
      const targetDeviceId =
        scope !== undefined
          ? parsePairedDeviceProject(scope.projectId).deviceId
          : null;
      const devices = Array.from(heldDevices.values()).filter(
        (device) =>
          (targetDeviceId === null || device.deviceId === targetDeviceId) &&
          !device.disposed &&
          device.state?.status === 'connected' &&
          device.state.capabilities.includes('approvals'),
      );
      if (devices.length === 0) return [];
      // Open a fence on every held device before reading so a cancellation
      // arriving on one device while another device's read is still in flight
      // is reconciled before returning the merged hydration snapshot.
      const fences = devices.map((device) => {
        const seq = ++device.approvalSyncSeq;
        const buffered: ApprovalDelta[] = [];
        device.activeApprovalSyncs.set(seq, buffered);
        return { device, seq, buffered };
      });
      try {
        const settled = await Promise.allSettled(
          fences.map(async ({ device }) =>
            device.api.invoke(device.deviceId, 'approval:pending-requests', []),
          ),
        );
        const results: ApprovalRequestEvent[] = [];
        for (let i = 0; i < fences.length; i += 1) {
          const fence = fences[i];
          const outcome = settled[i];
          if (!fence || !outcome) continue;
          // One computer's list, read to settle one card: a failed read is
          // not an empty list (CAN-8566).
          if (outcome.status === 'rejected' && targetDeviceId !== null)
            throw outcome.reason;
          if (outcome.status === 'rejected') {
            reportClientAppError(outcome.reason);
            continue;
          }
          const raw = outcome.value;
          if (fence.device.disposed || !Array.isArray(raw)) {
            continue;
          }
          const allowedScopes = new Set(
            fence.device.declaredScopes.map((scope) => localScopeKey(scope)),
          );
          const merged = new Map<string, ApprovalRequestEvent>();
          for (const item of raw) {
            if (!isApprovalRequestPayload(item)) continue;
            if (!allowedScopes.has(localScopeKey(item))) continue;
            try {
              const qualified = qualifyApprovalRequestEvent(
                fence.device.deviceId,
                item,
              );
              merged.set(qualified.requestId, qualified);
            } catch (error: unknown) {
              reportClientAppError(error);
            }
          }
          for (const delta of fence.buffered) {
            if (delta.kind === 'request') {
              merged.set(delta.event.requestId, delta.event);
            } else {
              merged.delete(delta.requestId);
            }
          }
          results.push(...merged.values());
        }
        return requireConfirmedAccount(results);
      } finally {
        for (const { device, seq } of fences) {
          device.activeApprovalSyncs.delete(seq);
        }
      }
    },

    onRequest: (cb) => addListener(approvalRequestListeners, cb),
    onCancelled: (cb) => addListener(approvalCancelledListeners, cb),
    onAutoResolved: (cb) => addListener(approvalAutoResolvedListeners, cb),

    respond: refuse('Answering tool approvals'),
    respondSecretInput: refuse('Answering secret approvals'),
    dismiss: refuse('Dismissing tool approvals'),
    setMode: refuse('Changing approval mode'),
  };

  const secretRequests: ChatBackendSecretRequestApi = {
    submit: refuse('Answering secret requests'),
    decline: refuse('Declining secret requests'),
  };

  async function setInterest(
    declaration: ChatInterestDeclaration,
  ): Promise<void> {
    const api = options.getApi();
    if (api === null) return;

    const byDevice = new Map<
      string,
      {
        focused: ChatInterestDeclaration['focused'];
        warm: ChatInterestDeclaration['warm'];
      }
    >();
    const bucket = (
      deviceId: string,
    ): {
      focused: ChatInterestDeclaration['focused'];
      warm: ChatInterestDeclaration['warm'];
    } => {
      let entry = byDevice.get(deviceId);
      if (!entry) {
        entry = { focused: [], warm: [] };
        byDevice.set(deviceId, entry);
      }
      return entry;
    };

    for (const ref of declaration.focused) {
      const parsed = parsePairedDeviceTarget(ref);
      bucket(parsed.deviceId).focused.push({
        projectId: parsed.projectId,
        worktreeId: parsed.worktreeId,
        chatId: parsed.chatId,
      });
    }
    for (const ref of declaration.warm) {
      const parsed = parsePairedDeviceTarget(ref);
      bucket(parsed.deviceId).warm.push({
        projectId: parsed.projectId,
        worktreeId: parsed.worktreeId,
        chatId: parsed.chatId,
      });
    }

    for (const deviceId of Array.from(declaredInterestByDevice.keys())) {
      if (!byDevice.has(deviceId)) {
        declaredInterestByDevice.delete(deviceId);
        if ((declaredScopesByDevice.get(deviceId)?.length ?? 0) === 0) {
          everHeldDevices.delete(deviceId);
          remoteControlOffDevices.delete(deviceId);
          if (!failedOpenScopesByDevice.has(deviceId))
            endedDevices.delete(deviceId);
        }
      }
    }

    const writes: Promise<void>[] = [];
    for (const [deviceId, refs] of byDevice) {
      const nextInterest: ChatInterestDeclaration = {
        focused: refs.focused,
        warm: refs.warm,
      };
      declaredInterestByDevice.set(deviceId, nextInterest);
      if (
        !heldDevices.has(deviceId) &&
        (endedDevices.has(deviceId) || remoteControlOffDevices.has(deviceId))
      ) {
        continue;
      }
      const device = ensureHeld(deviceId);
      device.declaredInterest = nextInterest;
      writes.push(sendDeclaredInterestToDevice(device));
    }
    for (const device of Array.from(heldDevices.values())) {
      if (byDevice.has(device.deviceId)) continue;
      if (hasAnyInterest(device.declaredInterest)) {
        device.declaredInterest = { focused: [], warm: [] };
        writes.push(sendDeclaredInterestToDevice(device));
      } else {
        device.declaredInterest = null;
      }
      maybeReleaseIdleDevice(device);
    }
    await Promise.all(writes);
  }

  /**
   * Its scopes stayed live while ended, so nothing would read them again:
   * it's held as a reconnect, and the reconnect recovery reads them.
   */
  function reopenEndedDevice(deviceId: string): void {
    if (!endedDevices.delete(deviceId) || options.getApi() === null) return;
    // Its hold may come now or from the read Reconnect starts next, for a
    // scope it no longer tracks (CAN-8757): either way, a refusal ends it.
    reopeningDevices.add(deviceId);
    if (
      (declaredScopesByDevice.get(deviceId)?.length ?? 0) > 0 ||
      hasAnyInterest(declaredInterestByDevice.get(deviceId) ?? null)
    )
      ensureHeld(deviceId);
  }

  function reacquireRemoteControlOffDevices(): void {
    if (options.getApi() === null) return;
    // A computer whose first hold failed never reported remote-control-off,
    // so its failed open scopes bring it back too, unless its session ended.
    for (const deviceId of Array.from(failedOpenScopesByDevice.keys())) {
      if (!heldDevices.has(deviceId) && !endedDevices.has(deviceId))
        ensureHeld(deviceId);
    }
    for (const deviceId of Array.from(remoteControlOffDevices)) {
      const hasScopes = (declaredScopesByDevice.get(deviceId)?.length ?? 0) > 0;
      const hasInterest = hasAnyInterest(
        declaredInterestByDevice.get(deviceId) ?? null,
      );
      if (!hasScopes && !hasInterest) {
        remoteControlOffDevices.delete(deviceId);
        continue;
      }
      if (heldDevices.has(deviceId)) {
        remoteControlOffDevices.delete(deviceId);
        continue;
      }
      remoteControlOffDevices.delete(deviceId);
      ensureHeld(deviceId);
    }
  }

  function forgetFailedOpenScope(qualified: ChatGetStateRequest): void {
    const scope = parsePairedDeviceScope(qualified);
    const key = `${scope.deviceId}\0${localScopeKey(scope)}`;
    failedScopeGenerations.set(key, (failedScopeGenerations.get(key) ?? 0) + 1);
    if (!failedOpenScopesByDevice.has(scope.deviceId)) return;
    dropFailedOpenScope(scope.deviceId, scope);
    const device = heldDevices.get(scope.deviceId);
    if (device && !device.reconnectInFlight) maybeReleaseIdleDevice(device);
  }

  function forgetDevice(deviceId: string): void {
    endedDevices.delete(deviceId);
    reopeningDevices.delete(deviceId);
    failedOpenScopesByDevice.delete(deviceId);
    // Its held pushes, hold and per-chat state go too (CAN-8307). The fence
    // counters (endedEpochByDevice, failedScopeGenerations) stay.
    releaseDeviceHold(deviceId);
    const kept = heldUpdates.filter((held) => held.deviceId !== deviceId);
    heldUpdates.splice(0, heldUpdates.length, ...kept);
    heldChars = kept.reduce((total, held) => total + held.chars, 0);
    droppedHeldScopes.delete(deviceId);
    declaredScopesByDevice.delete(deviceId);
    declaredInterestByDevice.delete(deviceId);
    everHeldDevices.delete(deviceId);
    remoteControlOffDevices.delete(deviceId);
    const owned = (key: string): boolean =>
      pairedComputerAddress(key.split('/')[0])?.deviceId === deviceId;
    for (const byKey of [
      canonicalActiveTurnByChat,
      optimisticActiveTurnByChat,
      scopeRevisionByKey,
    ])
      for (const key of Array.from(byKey.keys()))
        if (owned(key)) byKey.delete(key);
  }

  function recordDroppedHeldScope(
    deviceId: string,
    update: PairedComputerUpdate,
  ): void {
    if (update.type === 'reconnected') return;
    const payload: unknown = update.args[0];
    if (!isRecord(payload)) return;
    const { projectId, worktreeId } = payload;
    if (typeof projectId !== 'string' || typeof worktreeId !== 'string') return;
    // Only a scope this window reads can need reading again.
    const device = heldDevices.get(deviceId);
    if (!device || !isScopeDeclaredOnDevice(device, projectId, worktreeId))
      return;
    const scope = { projectId, worktreeId };
    const recorded = droppedHeldScopes.get(deviceId);
    if (recorded === 'every-declared-scope') return;
    const scopes =
      recorded ?? new Map<string, { projectId: string; worktreeId: string }>();
    const key = localScopeKey(scope);
    if (!scopes.has(key) && scopes.size >= MAX_DROPPED_SCOPES) {
      droppedHeldScopes.set(deviceId, 'every-declared-scope');
      return;
    }
    scopes.set(key, scope);
    droppedHeldScopes.set(deviceId, scopes);
  }

  function releaseHeldUpdates(): void {
    const queued = heldUpdates.splice(0);
    heldChars = 0;
    const dropped = new Map(droppedHeldScopes);
    droppedHeldScopes.clear();
    for (const { deviceId, update } of queued) handleUpdate(deviceId, update);
    for (const [deviceId, scopes] of dropped) {
      const device = heldDevices.get(deviceId);
      if (!device || device.disposed) continue;
      const refresh =
        scopes === 'every-declared-scope'
          ? qualifiedScopesForDevice(device)
          : Array.from(scopes.values())
              .filter((scope) =>
                isScopeDeclaredOnDevice(
                  device,
                  scope.projectId,
                  scope.worktreeId,
                ),
              )
              .map((scope) => ({
                projectId: qualifyPairedId(deviceId, scope.projectId),
                worktreeId: qualifyPairedId(deviceId, scope.worktreeId),
              }));
      if (refresh.length > 0) options.onDeviceReconnected?.(deviceId, refresh);
    }
    for (const device of heldDevices.values())
      void syncPendingApprovalsForDevice(device);
  }

  function closeAll(): void {
    heldUpdates.length = 0;
    heldChars = 0;
    droppedHeldScopes.clear();
    for (const deviceId of Array.from(heldDevices.keys())) {
      releaseDeviceHold(deviceId);
    }
    failedOpenScopesByDevice.clear();
    failedScopeGenerations.clear();
    endedEpochByDevice.clear();
    closeEpoch += 1;
    declaredScopesByDevice.clear();
    declaredInterestByDevice.clear();
    everHeldDevices.clear();
    remoteControlOffDevices.clear();
    endedDevices.clear();
    reopeningDevices.clear();
    canonicalActiveTurnByChat.clear();
    optimisticActiveTurnByChat.clear();
    scopeRevisionByKey.clear();
    options.onConnectionCleared?.();
    options.onModelCatalogCleared?.();
  }

  return {
    backend: { chat, approvals, secretRequests },
    dispatch: {
      sendMessage: sendWithFence,
      cancel: cancelWithFence,
      changeModel: changeModelWithFence,
      setModelSelectionMode: setModelSelectionModeWithFence,
      setMode: setModeWithFence,
      setPluginSelections: setPluginSelectionsWithFence,
      acknowledgeReadState: acknowledgeReadStateWithFence,
      markUnread: markUnreadWithFence,
      respondApproval: respondApprovalWithFence,
      answerQuestion: answerQuestionWithFence,
      createChat: createChatWithFence,
      queueAction: queueActionWithFence,
      resolvePlanExit: resolvePlanExitWithFence,
    },
    readPluginCatalog,
    readPluginSelections,
    readLiveBackgroundTasks,
    onLiveTasksPush: (cb) => addListener(liveTasksPushListeners, cb),
    readWorktreeSummary,
    onSummaryPush: (cb) => addListener(summaryPushListeners, cb),
    refreshWorktreeSummary,
    readChatWorkflowRun,
    readChatWorkflowAgentTranscript,
    readTaskOutput,
    delegationPageReads,
    readToolOutput,
    cancelToolOutput,
    readVisual,
    readImageBlock,
    refreshPullRequest,
    onPrStatusPush: (cb) => addListener(prStatusPushListeners, cb),
    readTrackedPlans,
    onPlansPush: (cb) => addListener(plansPushListeners, cb),
    invokeTerminal,
    releaseHeldUpdates,
    setInterest,
    reacquireRemoteControlOffDevices,
    reopenEndedDevice,
    isDeviceEnded: (deviceId) => endedDevices.has(deviceId),
    forgetFailedOpenScope,
    forgetDevice,
    closeAll,
  };
}
