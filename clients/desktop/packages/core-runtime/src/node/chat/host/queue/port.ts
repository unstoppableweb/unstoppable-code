import type { BotChatAddress } from '@canopy/agent-transcript/chat-state/bot-discovery';
import type { InputLedger } from '@canopy/agent-transcript/chat-state/chat-input-delivery';
import type { AgentSendAcceptanceFacts } from '@canopy/agent-transcript/chat-state/chat-send-actions';
import type { ProjectChatAddress } from '@canopy/agent-transcript/chat-state/project-discovery';
import type { TurnApproval } from '@canopy/agent-transcript/chat-state/send-approval-narrowing';
import type {
  ArchivedChatsFile,
  ChatCommandEnvelope,
  ChatCommandOutcome,
  ChatCommandResult,
  ChatCoreMutation,
  ChatJournalRecord,
  ChatQueueEditRequest,
  ChatQueueOrigin,
  ChatQueueTarget,
  ChatQueueUpdatedEvent,
  ChatRuntimeState,
  ChatSendMessageRequest,
  ChatStateChange,
  ChatTabsFile,
  ChatWatcherHeldOutcome,
  PersistedChatTab,
  PersistedCommandReceipt,
  PersistedHostQueuedMessage,
  RemoteControlChatSendIdentity,
} from '@canopy/agent-transcript/chat-state/types';
import type { PersistedChatMessage } from '@canopy/agent-transcript/types';
import type { CodexContextWindowSetting } from '@canopy/protocol/agent-model-config';
import type { TerminalPromptLatch } from '../../state/lib/remote-turn-input';
import type {
  AgentProviderType,
  ChatInterfaceMode,
} from '@canopy/protocol/agent-providers';
import type {
  ApprovalMode,
  ApprovalRule,
} from '@canopy/protocol/approval-policy';
import type { CodexSpeed } from '@canopy/protocol/automations';
import type { PersistedToolOutputReference } from '@canopy/protocol/canopy-core/core';
import type { ChatModel } from '@canopy/protocol/chat-models';
import type { ManagedDelegationMode } from '@canopy/protocol/delegation/discovery';
import type {
  ChatAgentSentCloudChatSender,
  ChatAgentSentPipelineSender,
  ChatInputAdmission,
  ChatInputDeliveryEvent,
  ChatInputDeliveryRow,
  ChatInputWithdrawal,
  ChatSteeringCapabilities,
} from '@canopy/protocol/remote-control/shell/input-delivery';
import type { ThinkingLevel } from '@canopy/protocol/thinking';
import type { AssertTrue, PortMembersAreExhaustive } from '../port-assertions';
import { installIntoChatSlot } from '../../install-slot';
import { queuePortState } from './port-state';

// from packages/desktop-shared/src/lib/chat-send-actions.ts:AgentSendRefusalCode
export type AgentSendRefusalCode =
  | 'not_found'
  | 'agent_origin_unavailable'
  | 'unknown_bot'
  | 'owner_boundary'
  | 'advisor_access_disabled'
  | 'owner_context_unavailable'
  | 'validation_failed'
  | 'cowork_folder_missing'
  | 'target_not_ready'
  | 'unsupported_action'
  /** The queued input cannot be steered now; it stays queued. */
  | 'missing_capability'
  /** A root agent's message to a chat with broader tool approvals. */
  | 'authorization_conflict'
  /** The approvals changed while the send was checked; retry it. */
  | 'stale_ui_state'
  /** An inline watcher's background authorization refused it; nothing was sent. */
  | 'policy_blocked'
  /** CAN-8174: the message's schedule would put a Bot past its schedule limit. */
  | 'quota_exceeded';

// from apps/desktop-app/src/main/agents/types.ts:AgentSession
export interface AgentSession {
  sendMessage(text: string, options?: AgentSessionSendOptions): void;
  getSteeringCapabilities?(): ChatSteeringCapabilities;
  /** Window selection on the live Codex thread, when a steerable turn is known. */
  getAppliedCodexContextWindow?(): CodexContextWindowSetting | undefined;
  getAppliedCodexThinkingLevel?(turnId: string): ThinkingLevel | undefined;
  getSteeringWorkingDirectory?(): string;
  /**
   * Where a steer submitted now would land: the provider session (Claude SDK
   * session id, Codex thread id) and, for Codex, the active root turn.
   */
  getSteeringTarget?(): SteeringTarget | undefined;
  /** With `target`, a provider whose live turn no longer matches refuses locally. */
  submitSteeringInput?(
    text: string,
    attemptId: string,
    userMessageId: string,
    target?: SteeringTarget,
    handoff?: TypedSteeringHandoff,
  ): Promise<ChatInputSubmitResult>;
  withdrawSteeringInput?(attemptId: string): Promise<ChatInputWithdrawal>;
  /** Settles the old result before returning; preserves the reusable query. */
  interruptWithPendingSweep?(): Promise<void>;
  hasPendingSteeringInput?(): boolean;
  /**
   * Whether the session has been torn down: destroyed, or — for providers
   * whose cancellation permanently ends the underlying provider stream —
   * canceled. `sendMessage` on a disposed session still enqueues into the
   * in-memory queue, but nothing will ever drain that queue to the provider,
   * so callers that need delivery honesty (e.g. the org-memory delivered
   * ack) must consult this after enqueueing. Absent means the implementation
   * cannot report liveness and callers should assume the session is live.
   */
  isDisposed?(): boolean;
  /**
   * Return the provider-owned persisted session/thread id once one exists.
   * This is intentionally a read-only handoff for lifecycle transitions; it
   * is not part of process or pool identity.
   */
  getProviderSessionId?(): string | undefined;
  /** True when this live session owns a proxy route for the exact MCP config. */
  usesMcpServerConfig?(
    serverId: string,
    configId: string,
  ): { displayName: string } | undefined;
  /** Queue app-server MCP refresh for this session's worker/profile. */
  reloadMcpServers?(): Promise<void>;
  /** Apply current-turn guidance when an enabled delegation policy changes. */
  setManagedDelegationMode?(mode: ManagedDelegationMode | undefined): void;
  /** Steer the currently active Codex root turn, if one is steerable. */
  steerActiveTurn?(
    text: string,
    clientUserMessageId?: string,
  ): Promise<boolean>;
  cancel(): Promise<void>;
  destroy(): Promise<void>;
  setPlanMode(enabled: boolean): Promise<void>;
  setApprovalMode(mode: ApprovalMode): Promise<void>;
  /**
   * The approval mode the session has applied, recorded by the session
   * manager: the wider one while a switch is pending or after one fails.
   * Undefined when unknown.
   */
  getAppliedApprovalMode?(): ApprovalMode | undefined;
  /**
   * The session approval rules the session evaluates, recorded by the session
   * manager: the live list its approvals read, including grants made in the
   * session and narrowing at a turn start. Undefined when unknown.
   */
  getAppliedApprovalRules?(): readonly ApprovalRule[] | undefined;
  /**
   * Apply the exact requested Codex speed to the next turn. Callers go through
   * `applyAgentSessionCodexSpeed`, which prefers this setter; the boolean
   * setters below are a Regular/Fast-only fallback and Ultra fast is rejected
   * when this setter is absent.
   */
  setSpeed?(speed: CodexSpeed): Promise<void>;
  /** @deprecated Use setSpeed. Regular/Fast-only compatibility adapter. */
  setFastMode?(enabled: boolean): Promise<void>;
  /** @deprecated Use setSpeed. */
  setCodexFastMode?(enabled: boolean): Promise<void>;
  /**
   * Apply a chat's resolved Codex context window before its next turn. A
   * change reloads the thread, since Codex reads the window only at load.
   */
  setContextWindow?(
    setting: CodexContextWindowSetting | undefined,
  ): Promise<void>;
  setCodexProposalMode?(mode: 'optional' | 'required'): Promise<void>;
  setCodexAppServerIdleTimeoutMinutes?(minutes: number): Promise<void>;
  setRtkEnabled?(enabled: boolean): Promise<void>;
  /**
   * When `setModel` and `setThinkingLevel` take effect. `next_turn` means a
   * setter only records the value for the next turn to apply; a running turn
   * keeps what it started with (`getAppliedTurnSettings`). Absent when the
   * session does not declare it.
   */
  readonly settingApplication?: ChatSessionSettingApplication;
  /**
   * The model and thinking level the running turn applied, after clamping
   * the effort to the model's levels, or the last turn's while idle.
   * Undefined before the first turn and while a turn is still preparing. A
   * provider that cannot acknowledge them fails that turn rather than
   * running with others.
   */
  getAppliedTurnSettings?(): AgentSessionTurnSettings | undefined;
  setThinkingLevel(level: ThinkingLevel): Promise<void>;
  setModel(model: ChatModel): Promise<void>;
}

// from apps/desktop-app/src/main/agents/types.ts:AgentSessionSendOptions
export interface AgentSessionSendOptions {
  /** The dispatcher identified this particular send as direct interactive input. */
  userInitiatedTurn?: boolean;
  /** Explicit selection plus the canonical host-owned attachment directory. */
  attachments?: { baseDir: string; paths: readonly string[] };
  /** Explicit user-authored sends only; continuations/automation default to false. */
  countsTowardSkillUsage?: boolean;
  userMessageId?: string;
  /** Host execution identity, independent of a reused visible prompt anchor. */
  lifecycleExecutionId?: string;
  /** Antigravity acknowledges a seeded prompt after the native turn completes. */
  onPromptCompleted?: () => Promise<void>;
  /**
   * Sealed workflow assistant attachments the turn delivers (phase 01e4).
   * Claude and Codex bind them to the session's Pipeline Editor runtime under
   * `userMessageId`; the provider reads each through ReadWorkflowAttachment,
   * in memory, and no decrypted copy is written to disk.
   */
  inMemoryAttachments?: readonly WorkflowAttachmentRef[];
}

// from apps/desktop-app/src/main/agents/types.ts:AgentSessionTurnSettings
export type AgentSessionTurnSettings = ChatSessionTurnSettings;

// from apps/desktop-app/src/main/services/chat-dispatch-authorization.ts:AuthorizedChatDispatch
export interface AuthorizedChatDispatch {
  readonly authorizationToken: symbol;
  readonly scope: ChatTurnStateScope;
  readonly dispatchOwner: symbol;
  readonly userMessageId: string;
  readonly operationEpoch: number;
  readonly kind: ChatDispatchKind;
  readonly canDispatch?: ChatPairingCheck;
}

// from packages/desktop-shared/src/lib/chat-watcher-contracts.ts:CanonicalChatAddress
export type CanonicalChatAddress = ProjectChatAddress | BotChatAddress;

// from apps/desktop-app/src/main/services/chat-state-reducer.ts:CanonicalChatState
export interface CanonicalChatState {
  tabsFile: ChatTabsFile;
  archivesFile: ArchivedChatsFile;
  runtimeByChatId: Record<string, ChatRuntimeState>;
}

// from apps/desktop-app/src/main/services/chat-dispatch-authorization.ts:ChatDispatchKind
export type ChatDispatchKind = 'ordinary';

// from apps/desktop-app/src/main/agents/types.ts:ChatInputSubmitResult
export type ChatInputSubmitResult =
  | ChatInputAdmission
  | {
      kind: 'pending';
      attemptId: string;
      /** Resolves once with the provider's final answer to a soft-timed-out submit. */
      settlement?: Promise<ChatInputAdmission>;
    };

// from apps/desktop-app/src/main/services/active-chat-input.ts:ChatLifecycleTarget
export interface ChatLifecycleTarget {
  projectId: string;
  worktreeId: string;
  chatId: string;
}

// from apps/desktop-app/src/main/services/chat-state-contracts.ts:ChatMutationOptions
export interface ChatMutationOptions {
  source: ChatJournalRecord['source'];
  mutationId?: string;
  commandResult?: Omit<PersistedCommandReceipt, 'revision'>;
  checkpoint?: boolean;
  expectedRevision?: number;
  /** Reserved for the semantic removal committed by deleteScope itself. */
  allowDuringScopeDeletion?: boolean;
  /** Explicit transcript selection used by the per-chat storage backend. */
  chatIds?: readonly string[];
  fullTranscript?: boolean;
  /**
   * Set by a turn start that must move an already-committed prompt to its
   * dispatch position (phase 25): the full rewrite it causes is reported
   * with this reason instead of a patch or removal.
   */
  rewriteReason?: 'prompt_relocation';
  /**
   * An initiated send's `chat.initiated` change (CAN-4174), published with
   * this commit when it applies; never journaled.
   */
  initiated?: Extract<ChatStateChange, { type: 'chat.initiated' }>;
  /** Async preparation performed after durable payload staging. */
  preparePublish?: () => Promise<void>;
  /** Synchronous guard immediately before durable publication starts. */
  beforePublish?: () => void;
}

// from apps/desktop-app/src/main/services/chat-dispatch-authorization.ts:ChatPairingCheck
export type ChatPairingCheck = () => boolean;

// from apps/desktop-app/src/main/services/chat-input-delivery-state.ts:ChatPickupVerdict
export type ChatPickupVerdict = 'accepted' | 'already-accepted' | 'rejected';

// from apps/desktop-app/src/main/services/chat-queue-service.ts:ChatQueueCommandResult
export type ChatQueueCommandResult = {
  commandId: string;
  outcome: ChatCommandOutcome;
  entityId?: string | undefined;
  messageId?: string | undefined;
  reason?: string | undefined;
  archivedAt?: string | undefined;
  portalSend?: RemoteControlChatSendIdentity | undefined;
  agentSendAcceptance?: AgentSendAcceptanceFacts | undefined;
  agentSteeringActor?:
    | {
        kind: 'project';
        projectType: 'code' | 'cowork';
        projectId: string;
        taskId: string;
        chatId: string;
      }
    | { kind: 'bot'; botId: string; taskId: string; chatId: string }
    | ChatAgentSentPipelineSender
    | ChatAgentSentCloudChatSender
    | undefined;
  workflowSteerPending?: true | undefined;
  workflowSteerAttempt?:
    | { attemptId: string; epoch: number; queuedMessageId: string }
    | undefined;
  workflowSteerRestore?:
    | {
        attemptId: string;
        epoch: number;
        queuedMessageId: string;
        queueRevision: number;
        precedingQueueIds?: string[] | undefined;
      }
    | undefined;
  workflowSteerRefusal?: 'agent_origin_unavailable' | undefined;
  workflowSteerRefused?: true | undefined;
  retryAttempt?: number | undefined;
  createRequestFingerprint?: string | undefined;
  queueRequestFingerprint?: string | undefined;
};

// from apps/desktop-app/src/main/services/chat-queue-service.ts:ChatQueueDispatchOptions
export type ChatQueueDispatchOptions = Pick<
  PersistedHostQueuedMessage,
  'requiredAccountProxyConnectionId'
> & {
  /** Host-only: explicit force of a confirmed funded credit hold. */
  creditRetryAttemptId?: string;
  /**
   * Host-only: a Run now command receipt. It commits with the send's
   * acceptance, never with the dequeue, so a dispatch that backs off leaves
   * no receipt and the same command id can run again.
   */
  acceptanceReceipt?: ChatQueueCommandResult;
  /**
   * Host-only: the dispatcher reports whether the provider received the
   * prompt, `true` once it did and `false` when it ended the send first.
   * Run now answers applied only for a send that was handed off.
   */
  reportHandoff?: (handedOff: boolean) => void;
  /** Host-only: whether a Stop cancelled this queued send (CAN-8630). */
  isStopped?: () => boolean;
  /**
   * Host-only: the request its caller queued, when the dispatch sends a
   * copy; the caller's options are keyed by that request (CAN-8798).
   */
  callerRequest?: ChatSendMessageRequest;
};

// from apps/desktop-app/src/main/services/chat-queue-service.ts:ChatQueueEntryGuard
export interface ChatQueueEntryGuard {
  /** The revision the caller read; absent skips the check. */
  readonly entryRevision?: number;
}

// from apps/desktop-app/src/main/services/chat-queue-service.ts:ChatQueueMutationResult
export type ChatQueueMutationResult =
  | 'applied'
  | 'not_found'
  | 'busy'
  | 'conflict';

// from apps/desktop-app/src/main/services/chat-queue-service.ts:ChatQueuePersistenceMutation
export type ChatQueuePersistenceMutation =
  | {
      type: 'agent-send-accepted';
      request: ChatSendMessageRequest;
      acceptance: AgentSendAcceptanceFacts;
      commandResult?: ChatQueueCommandResult;
    }
  | {
      type: 'restore-input';
      request: ChatSendMessageRequest;
      rowId: string;
      steerAttemptId?: string;
      epoch: number;
      /** The steer restore intent the row must still carry (CAN-8517). */
      intent?: string;
      ordinaryOnly?: true;
      allowUncertain?: true;
      continuation?: { attemptId: string; epoch: number };
      /** Async question reopened because the user edited this answer. */
      restoredAsyncQuestionId?: string;
      commandResult?: ChatQueueCommandResult;
    }
  | {
      type: 'edit';
      request: ChatSendMessageRequest;
      /** Async question reopened when this queued answer became ordinary text. */
      restoredAsyncQuestionId?: string;
      commandResult?: ChatQueueCommandResult;
    }
  | {
      type: 'cancel';
      request: ChatSendMessageRequest;
      lastErrorMessage?: string;
      /** The row is retired, but its prompt stays as a failed turn. */
      keepPromptAsFailed?: true;
      agentSendRefusalCode?: AgentSendRefusalCode;
      commandResult?: ChatQueueCommandResult;
    }
  | {
      /** Order-only commit: the complete queue order is the runtime patch. */
      type: 'move';
      commandResult?: ChatQueueCommandResult;
    }
  | {
      type: 'consume-restored-input';
      request: ChatSendMessageRequest;
      commandResult?: ChatQueueCommandResult;
    }
  | {
      type: 'force';
      request: ChatSendMessageRequest;
      commandResult?: ChatQueueCommandResult;
    }
  | {
      /** Cancels a still-queued agent acceptance row; never touches the transcript. */
      type: 'settle-agent-input';
      request: ChatSendMessageRequest;
      reason: string;
      commandResult?: ChatQueueCommandResult;
    }
  | {
      /**
       * The sends taken off the queue, in order, because the worktree setup
       * that held them ended `outcome`; their turns end that way in the
       * commit that removes them.
       */
      type: 'end-setup-held';
      requests: readonly ChatSendMessageRequest[];
      outcome: 'cancelled' | 'failed';
    };

// from apps/desktop-app/src/main/services/chat-queue-service.ts:ChatQueuePersistenceWrite
export interface ChatQueuePersistenceWrite {
  /** Settles once the chat's previous queue save holds its commit position. */
  readonly after: Promise<void>;
  /** Called once this save holds its commit position. */
  readonly onQueued: () => void;
  /** A remote action's pairing check, run at the write boundary. */
  readonly beforePublish?: () => void;
}

// from apps/desktop-app/src/main/services/chat-queue-service.ts:ChatQueueSubmitOptions
export type ChatQueueSubmitOptions = ChatQueueDispatchOptions & {
  canCommit?: ChatPairingCheck;
};

// from apps/desktop-app/src/main/services/chat-state-v2-backend.ts:ChatReadSelection
export interface ChatReadSelection {
  chatIds?: readonly string[];
  fullTranscript?: boolean;
  /**
   * Return stored delegation cards without the stream descriptor overlay.
   * Startup recovery only: a whole-chat replacement built from overlaid
   * cards would drop their stored text and reference pairs (phase 11b, B4).
   */
  rawStreamCards?: boolean;
  pageOnly?: boolean;
  /** Own-card lookup; legacy cards may also hydrate origin/sibling anchors. */
  messageAnchor?: {
    messageId: string;
    fallbackMessageId?: string;
    previousRunMessageId?: string;
  };
}

// from apps/desktop-app/src/main/services/chat-state-contracts.ts:ChatScopeKey
export interface ChatScopeKey {
  projectId: string;
  worktreeId: string;
}

// from apps/desktop-app/src/main/services/chat-send-admission.ts:ChatSendAdmissionCheck
export type ChatSendAdmissionCheck = (
  tab: ChatSendAdmissionTab,
) => string | undefined;

// from apps/desktop-app/src/main/services/chat-send-admission.ts:ChatSendAdmissionTab
export type ChatSendAdmissionTab = TerminalDrivenChatTab &
  Pick<
    PersistedChatTab,
    'approvalMode' | 'sessionApprovalRules' | 'selectedRepoId'
  >;

// from apps/desktop-app/src/main/services/chat-send-admission.ts:ChatSendAdmissionTarget
export interface ChatSendAdmissionTarget {
  projectId: string;
  worktreeId: string;
  chatId: string;
  userMessageId: string;
}

// from packages/desktop-shared/src/types.ts:ChatSessionSettingApplication
export interface ChatSessionSettingApplication {
  model: 'live' | 'next_turn';
  thinkingLevel: 'live' | 'next_turn';
}

// from packages/desktop-shared/src/types.ts:ChatSessionTurnSettings
export interface ChatSessionTurnSettings {
  model?: ChatModel;
  thinkingLevel?: ThinkingLevel;
}

// from apps/desktop-app/src/main/services/chat-state-contracts.ts:ChatStateCommit
export interface ChatStateCommit {
  /** S2 supplies descriptor-only card changes after durable admission. */
  cardChanges?: Extract<
    ChatStateChange,
    { type: 'delegation.card_state_updated' }
  >[];
  /**
   * The `chat.initiated` change of an initiated send this commit accepted
   * (CAN-4174): published with the commit, never journaled.
   */
  initiatedChanges?: Extract<ChatStateChange, { type: 'chat.initiated' }>[];
  projectId: string;
  worktreeId: string;
  baseRevision: number;
  revision: number;
  record: ChatJournalRecord;
  state: CanonicalChatState;
  /** True only when this call appended a new durable journal record. */
  applied: boolean;
  /**
   * Chat ids whose `transcript.updated` change must carry `reset`: the commit
   * shifted existing rows' logical ranks, or removed or replaced rows. Absent
   * when the backend does not report it; publishers then apply the mutation
   * rule.
   */
  transcriptResets?: readonly string[];
  /**
   * Chats whose delegation state advanced the revision without a change a
   * window shows (a stream's registration or opening, rows on a stream with
   * no card state, a receipt). Their unchanged transcript descriptors stand
   * in for the change, so the revision chain has no gap to resync over.
   */
  advancedChatIds?: readonly string[];
  /**
   * Chats whose marker revision this commit raised (CAN-7866). Only their
   * pushes carry a marker-only patch. Absent when the backend does not
   * report it; publishers then add the patch to every change that can raise.
   */
  markerRaisedChatIds?: readonly string[];
}

// from apps/desktop-app/src/main/services/chat-state-contracts.ts:ChatStateTransactionContext
export interface ChatStateTransactionContext {
  readonly activeTabRevision: number;
  getRemoteControlSendReceipt(
    userMessageId: string,
  ): PersistedCommandReceipt | undefined;
  hasRemovedTab(tabId: string): boolean;
  hasRemovedArchiveEntry(archiveEntryId: string): boolean;
  /** Omitting chatId retains the legacy scope-wide fence. */
  hasRemovedMessage(messageId: string, chatId?: string): boolean;
  /**
   * Format 4 scopes only; absent otherwise and in older repositories. Lets
   * ingest publish a final body from chunks inside the transaction, under its
   * rollback, instead of building the whole body string.
   */
  transcriptFields?: TranscriptFieldPreparation;
}

// from apps/desktop-app/src/main/services/chat-state-v2-repository.ts:ChatStateTransactionOptions
export type ChatStateTransactionOptions = V2MutationOptions & {
  /** Only trusted Primary-role helpers may set or clear the mirror role. */
  trustedPrimaryRoleChange?: true;
  /** Only whole-scope deletion may remove protected Primary chats. */
  allowPrimaryScopeDeletion?: true;
  /**
   * Only the Claude terminal session, for a prompt it just submitted, decides
   * the remote-turn latch this way (CAN-8335): it is the one way besides a
   * turn's bind to clear it.
   */
  terminalPrompt?: TerminalPromptLatch;
  /**
   * A refused remote prompt that only the queue's cancel writes (CAN-8775):
   * it never ran, so it doesn't set the remote-turn latch.
   */
  unsentRemoteInputId?: string;
  /**
   * Called synchronously once the transaction holds its place in the scope's
   * commit order (its turn of the scope lease is queued). A producer that
   * must keep its own order may submit its next transaction from then on,
   * without waiting for this one to be durable.
   */
  onQueued?: () => void;
};

// from apps/desktop-app/src/main/services/chat-turn-state-handoff.ts:ChatTurnStateScope
export interface ChatTurnStateScope {
  projectId: string;
  worktreeId: string;
  chatId: string;
}

// from apps/desktop-app/src/main/services/chat-input-delivery-coordinator.ts:CommandReceipt
export type CommandReceipt = {
  commandId: string;
  outcome: ChatCommandOutcome;
  entityId?: string | undefined;
  messageId?: string | undefined;
  reason?: string | undefined;
  archivedAt?: string | undefined;
  portalSend?: RemoteControlChatSendIdentity | undefined;
  agentSendAcceptance?: AgentSendAcceptanceFacts | undefined;
  agentSteeringActor?:
    | {
        kind: 'project';
        projectType: 'code' | 'cowork';
        projectId: string;
        taskId: string;
        chatId: string;
      }
    | { kind: 'bot'; botId: string; taskId: string; chatId: string }
    | ChatAgentSentPipelineSender
    | ChatAgentSentCloudChatSender
    | undefined;
  workflowSteerPending?: true | undefined;
  workflowSteerAttempt?:
    | { attemptId: string; epoch: number; queuedMessageId: string }
    | undefined;
  workflowSteerRestore?:
    | {
        attemptId: string;
        epoch: number;
        queuedMessageId: string;
        queueRevision: number;
        precedingQueueIds?: string[] | undefined;
      }
    | undefined;
  workflowSteerRefusal?: 'agent_origin_unavailable' | undefined;
  workflowSteerRefused?: true | undefined;
  retryAttempt?: number | undefined;
  createRequestFingerprint?: string | undefined;
};

// from apps/desktop-app/src/main/services/chat-input-delivery-coordinator.ts:GeneratedSteeringResult
export type GeneratedSteeringResult =
  | { status: 'handled' | 'fallback' }
  | {
      status: 'requeue';
      rowId: string;
      epoch: number;
      continuation?: OrdinaryInputContinuation;
      /** Final watcher authorization refused this claimed attempt before provider I/O. */
      watcherDeliveryHeld?: ChatWatcherHeldOutcome;
    };

// from apps/desktop-app/src/main/services/chat-input-delivery-coordinator.ts:HistoryResolutionFence
export interface HistoryResolutionFence {
  rowId: string;
  currentAttemptId: string;
  epoch: number;
  matched: boolean;
  /** The pairing check of the remote action that triggered it (CAN-8712). */
  canCommit?: ChatPairingCheck;
}

// from apps/desktop-app/src/main/services/chat-input-delivery-state.ts:InputDeliveryObservation
export interface InputDeliveryObservation {
  observed: boolean;
  pickup?: ChatPickupVerdict;
}

// from apps/desktop-app/src/main/services/chat-input-delivery-coordinator.ts:InputDeliveryRepository
export type InputDeliveryRepository = {
  getReceipt: (
    scope: ChatScopeKey,
    commandId: string,
  ) => Promise<PersistedCommandReceipt | undefined>;
  getRevision: (scope: ChatScopeKey) => Promise<number>;
  getState: (
    scope: ChatScopeKey,
    selection?: ChatReadSelection,
  ) => Promise<CanonicalChatState>;
  transactWith: (
    scope: ChatScopeKey,
    build: (
      current: CanonicalChatState,
      revision: number,
      context: ChatStateTransactionContext,
    ) => ChatCoreMutation[] | Promise<ChatCoreMutation[]>,
    options: ChatStateTransactionOptions,
  ) => Promise<ChatStateCommit>;
};

// from apps/desktop-app/src/main/services/chat-input-delivery-coordinator.ts:InputPickupObserver
export type InputPickupObserver = (
  target: Target,
  row: InputRow,
  event: ChatInputDeliveryEvent,
) => Promise<void>;

// from apps/desktop-app/src/main/services/chat-input-delivery-state.ts:InputRow
export type InputRow = ChatInputDeliveryRow<ChatSendMessageRequest>;

// from apps/desktop-app/src/main/services/chat-input-delivery-coordinator.ts:OrdinaryInputContinuation
export interface OrdinaryInputContinuation {
  attemptId: string;
  epoch: number;
}

// from apps/desktop-app/src/main/services/chat-input-delivery-coordinator.ts:PendingSubmitSettlementFence
export interface PendingSubmitSettlementFence {
  rowId: string;
  epoch: number;
  matched: boolean;
}

// from apps/desktop-app/src/main/services/chat-input-delivery-coordinator.ts:Receipt
export type Receipt = {
  commandId: string;
  outcome: 'applied';
  entityId: string;
  agentSteeringActor?: Extract<
    ChatCommandEnvelope['command'],
    { type: 'chat.steer_queued_message' }
  >['agentSteeringActor'];
};

// from apps/desktop-app/src/main/lib/resolve-worktree.ts:resolveWorktreeTargetIds (function type)
export type ResolveWorktreeTargetIdsFn = (
  projectId: string,
  worktreeId: string,
) => WorktreeTargetIds | null;

// from apps/desktop-app/src/main/services/chat-queue-service.ts:RestoreQueueInputOptions
export interface RestoreQueueInputOptions {
  ordinaryOnly?: boolean;
  waitForQueue?: boolean;
  allowUncertain?: true;
  continuation?: { attemptId: string; epoch: number };
  /** An undispatched workflow steer can restore its original queue entry. */
  steerRetry?: {
    attemptId: string;
    queuedMessageId: string;
    revision: number;
    precedingQueueIds?: readonly string[];
  };
  /** A remote sender's live pairing check, kept on the restored row (CAN-7947). */
  canCommit?: ChatPairingCheck;
  /** Another computer's row with no live check: back in the queue held (CAN-8517). */
  held?: true;
  /** The steer restore intent the row must still carry (CAN-8517). */
  intent?: string;
}

// from apps/desktop-app/src/main/services/chat-input-delivery-coordinator.ts:SessionLookup
export type SessionLookup = (
  target: Target,
) => Promise<AgentSession | undefined>;

// from apps/desktop-app/src/main/services/chat-input-delivery-coordinator.ts:SteerClaim
export type SteerClaim = Receipt & {
  commandAttempt?: number;
  queuedMessageId?: string;
  queueRevision?: number;
  precedingQueueIds?: string[];
};

// from apps/desktop-app/src/main/services/chat-input-delivery-coordinator.ts:SteerPairing
export interface SteerPairing {
  readonly actor?: ChatPairingCheck;
  readonly row?: ChatPairingCheck;
}

// from apps/desktop-app/src/main/agents/types.ts:SteeringTarget
export interface SteeringTarget {
  sessionId: string;
  turnId?: string;
}

// from apps/desktop-app/src/main/services/chat-input-delivery-coordinator.ts:Target
export type Target = ChatScopeKey & { chatId: string };

// from apps/desktop-app/src/main/lib/terminal-driven-chat.ts:TerminalDrivenChatTab
export type TerminalDrivenChatTab = {
  model?: string | undefined;
  sdkSessionId?: string | undefined;
  interfaceMode?: ChatInterfaceMode | undefined;
  providerType?: AgentProviderType | undefined;
  kind?: 'chat' | 'file' | undefined;
};

export type { TerminalPromptLatch };

// from apps/desktop-app/src/main/services/chat-state-contracts.ts:TranscriptFieldPreparation
export interface TranscriptFieldPreparation {
  readonly format: 4;
  /** The reference `ChatTranscriptArtifacts.put` would give the joined chunks. */
  publish(
    chatId: string,
    chunks: Iterable<string> | AsyncIterable<string>,
    signal?: AbortSignal,
  ): Promise<PersistedToolOutputReference>;
}

// from apps/desktop-app/src/main/agents/types.ts:TypedSteeringHandoff
export interface TypedSteeringHandoff {
  expectedTurnId: string;
  /** Synchronous check of the queue head and the captured settings revision. */
  canHandoff(): boolean;
}

// from apps/desktop-app/src/main/services/chat-state-v2-backend.ts:V2MutationOptions
export interface V2MutationOptions
  extends ChatMutationOptions, ChatReadSelection {}

// from packages/desktop-shared/src/lib/chat-watcher-contracts.ts:WatcherDeliveryIngressCheck
export type WatcherDeliveryIngressCheck = (
  deliveryId: string,
  target: CanonicalChatAddress | null,
) => Promise<{ allowed: true } | ({ allowed: false } & ChatWatcherHeldOutcome)>;

// from apps/desktop-app/src/main/pipeline-editor/workflow-turn-attachments.ts:WorkflowAttachmentRef
export interface WorkflowAttachmentRef {
  readonly blobId: string;
  readonly filename: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
}

// from apps/desktop-app/src/main/lib/resolve-worktree.ts:WorktreeTargetIds
export interface WorktreeTargetIds {
  projectId: string;
  worktreeId: string;
}

// from apps/desktop-app/src/main/services/chat-queue-service.ts:ChatQueueService (restricted to the 20 members moved code reaches)
export interface ChatQueueService {
  readonly arrivingRowIds: (
    projectId: string,
    worktreeId: string,
  ) => Map<string, ReadonlySet<string>>;
  readonly beginInputHydration: (
    projectId: string,
    worktreeId: string,
  ) => () => void;
  readonly cancel: (
    target: ChatQueueTarget,
    entryId: string,
    commandResult?: ChatQueueCommandResult,
    guard?: ChatQueueEntryGuard,
    canCommit?: ChatPairingCheck,
    liveRowsOnly?: boolean,
  ) => Promise<ChatQueueMutationResult>;
  readonly dispatchingUserMessageId: (
    target: ChatQueueTarget,
  ) => string | undefined;
  readonly edit: (
    request: ChatQueueEditRequest,
    commandResult?: ChatQueueCommandResult,
    attachmentMode?: 'replace' | 'preserve',
    guard?: ChatQueueEntryGuard,
    canCommit?: ChatPairingCheck,
    holdOwner?: string,
  ) => Promise<ChatQueueMutationResult>;
  readonly force: (
    target: ChatQueueTarget,
    entryId: string,
    commandResult?: ChatQueueCommandResult,
    guard?: ChatQueueEntryGuard,
    canCommit?: ChatPairingCheck,
    releaseHold?: true,
  ) => Promise<ChatQueueMutationResult>;
  readonly getWorktreeSnapshots: (
    projectId: string,
    worktreeId: string,
  ) => ChatQueueUpdatedEvent[];
  readonly holdForWorktreeSetup: (
    target: ChatQueueTarget,
    turnUserMessageId?: string,
  ) => void;
  readonly holdsUserMessage: (
    target: ChatQueueTarget,
    userMessageId: string,
  ) => boolean;
  readonly hydratePersistedInput: (
    request: ChatSendMessageRequest,
    rowId: string,
    origin: ChatQueueOrigin,
    enqueuedAtMs: number,
    authenticationAttemptId?: string,
    requiredAccountProxyConnectionId?: string,
    options?: {
      atHead?: boolean;
      ordinaryOnly?: boolean;
      creditRefused?: boolean;
      revision?: number;
    },
  ) => void;
  readonly isTurnActive: (target: ChatQueueTarget) => boolean;
  readonly move: (
    target: ChatQueueTarget,
    entryId: string,
    beforeEntryId: string | null,
    commandResult?: ChatQueueCommandResult,
    guard?: ChatQueueEntryGuard,
    canCommit?: ChatPairingCheck,
  ) => Promise<ChatQueueMutationResult>;
  readonly releaseInputOwnership: (target: ChatQueueTarget) => void;
  readonly releaseWorktreeSetupHold: (
    target: ChatQueueTarget,
    options?: { firstUserMessageId?: string },
  ) => void;
  readonly restoreWithdrawnInput: (
    request: ChatSendMessageRequest,
    rowId: string,
    receipt: ChatQueueCommandResult | undefined,
    epoch: number,
    origin?: ChatQueueOrigin,
    restoredAsyncQuestionId?: string,
    options?: RestoreQueueInputOptions,
  ) => Promise<void>;
  readonly setEditLock: (
    target: ChatQueueTarget,
    entryId: string,
    locked: boolean,
    acquisitionId?: string,
    guard?: ChatQueueEntryGuard,
    canCommit?: ChatPairingCheck,
    holdOwner?: string,
  ) => Promise<ChatQueueMutationResult>;
  readonly steer: (
    target: ChatQueueTarget,
    entryId: string,
    receipt: ChatQueueCommandResult & { commandAttempt?: number },
    guard?: ChatQueueEntryGuard,
    canCommit?: ChatPairingCheck,
  ) => Promise<ChatQueueMutationResult>;
  readonly submit: (
    request: ChatSendMessageRequest,
    origin: ChatQueueOrigin,
    beforeImmediateDispatch?: (options: {
      cancelledBeforeDispatch: boolean;
      startsTurn: boolean;
    }) => Promise<void>,
    options?: ChatQueueSubmitOptions,
  ) => Promise<void>;
  readonly takeWorktreeSetupHeldSends: (
    target: ChatQueueTarget,
    outcome: 'cancelled' | 'failed',
  ) => Promise<ChatSendMessageRequest[]>;
  readonly updateQueuedPluginSelections: (
    target: ChatQueueTarget,
    pluginSelections: ChatSendMessageRequest['pluginSelections'],
    deferredToolsAllowed: ChatSendMessageRequest['deferredToolsAllowed'],
  ) => void;
}

// from apps/desktop-app/src/main/services/chat-input-delivery-coordinator.ts:ChatInputDeliveryCoordinator (restricted to the 18 members reached through it)
export interface ChatInputDeliveryCoordinatorMembers {
  readonly action: (
    envelope: ChatCommandEnvelope,
    canCommit?: ChatPairingCheck,
    remoteInput?: boolean,
  ) => Promise<ChatCommandResult>;
  readonly capabilities: (
    target: Target,
  ) => Promise<ChatSteeringCapabilities | undefined>;
  readonly hasQueueCheck: (
    target: Target,
    rowId: string,
    commandId: string,
  ) => boolean;
  readonly holdsLiveQueueCheck: (
    target: Target,
    rowId: string,
    commandId: string,
  ) => boolean;
  readonly isRestoringSteer: (target: Target, rowId: string) => boolean;
  readonly observeWithResult: (
    target: Target,
    event: ChatInputDeliveryEvent,
    settlementFence?: PendingSubmitSettlementFence,
    historyFence?: HistoryResolutionFence,
  ) => Promise<InputDeliveryObservation>;
  readonly recover: (target: Target, observed?: InputLedger) => Promise<void>;
  readonly restoreWorkflowSteer: (
    target: Target,
    receipt: CommandReceipt,
    canCommit?: ChatPairingCheck,
  ) => Promise<'applied' | 'rejected' | 'not_found' | void>;
  readonly retryHeldSteerRestores: (target: Target) => Promise<void>;
  readonly scheduleHistoryResolution: (target: Target) => void;
  readonly settlePendingWorkflowSteer: (
    target: Target,
    receipt: CommandReceipt,
  ) => Promise<'applied' | 'rejected' | 'not_found'>;
  readonly settleRevokedQueueIntent: (
    target: Target,
    rowId: string,
    commandId: string,
  ) => Promise<void>;
  readonly settleUncheckedContinuation: (
    target: Target,
    rowId: string,
    continuation: { attemptId: string; epoch: number },
  ) => Promise<void>;
  readonly releaseSteerRestoration: (target: Target, rowId: string) => void;
  readonly steerGenerated: (
    request: ChatSendMessageRequest,
    queuedIds: () => string[],
    origin: 'desktop' | 'portal',
    allowSteering: boolean,
    canSteerNow?: () => boolean,
    onClaimed?: () => void,
  ) => Promise<GeneratedSteeringResult>;
  readonly steerQueued: (
    request: ChatSendMessageRequest,
    queuedIds: () => string[],
    receipt: SteerClaim,
    claimed: () => void,
    origin?: 'desktop' | 'portal',
    ordinaryFallback?: 'restore' | 'requeue',
    pairing?: SteerPairing,
  ) => Promise<boolean>;
  readonly steerQueuedGenerated: (
    request: ChatSendMessageRequest,
    queuedIds: () => string[],
    origin: 'desktop' | 'portal',
    canSteerNow: () => boolean,
    claimed: () => void,
  ) => Promise<GeneratedSteeringResult>;
  readonly stop: (
    target: Target,
    operation: () => Promise<void>,
    beforePublish?: () => void,
  ) => Promise<void>;
}

export interface QueuePort {
  readonly detachInputDelivery: (
    tab: PersistedChatTab,
    target: { projectId: string; worktreeId: string; chatId: string },
    createId: () => string,
  ) => PersistedChatTab['inputDelivery'];
  readonly inputSettingsKey: (tab: PersistedChatTab) => string;
  readonly validOrdinaryContinuation: (
    ledger: InputLedger,
    row: InputLedger['rows'][number],
  ) => { attemptId: string; epoch: number } | undefined;
  readonly observeTerminalInputDelivery: (
    tab: PersistedChatTab,
    inputId: string,
    now: number,
    phase?: 'picked-up' | 'unknown',
  ) => PersistedChatTab;
  readonly retainedTerminalAgentInput: (
    tab: PersistedChatTab,
    userMessageId: string,
  ) => ChatSendMessageRequest | undefined;
  readonly retainedTerminalInput: (
    tab: PersistedChatTab,
    userMessageId: string,
  ) => ChatSendMessageRequest | undefined;
  readonly settleTerminalAgentImports: (
    tab: PersistedChatTab,
    messages: readonly PersistedChatMessage[],
    now: number,
  ) => PersistedChatTab;
  readonly checkWatcherDeliveryIngress: (
    request: ChatLifecycleTarget & {
      watcherFired?: unknown;
      watcherDeliveryId?: string;
    },
  ) => Promise<Awaited<ReturnType<WatcherDeliveryIngressCheck>>>;
  readonly getChatQueueService: () => ChatQueueService;
  readonly chatSendAdmissionCheck: (
    target: ChatSendAdmissionTarget,
  ) => ChatSendAdmissionCheck | undefined;
  readonly assertWorktreeChatSendNotSplitLocked: (
    projectId: string,
    worktreeId: string,
  ) => NonNullable<ReturnType<ResolveWorktreeTargetIdsFn>>;
  readonly inputRequestMatchesNonApprovalSettings: (
    request: ChatSendMessageRequest,
    tab: PersistedChatTab,
  ) => boolean;
  readonly inputRequestMatchesSettings: (
    request: ChatSendMessageRequest,
    tab: PersistedChatTab,
    turn: TurnApproval,
    sessionApprovalMode: ApprovalMode | undefined,
    sessionApprovalRules: readonly ApprovalRule[] | undefined,
  ) => boolean;
  readonly inputSettingsKeyMatchesNonApproval: (
    tab: PersistedChatTab,
    settingsKey: string,
  ) => boolean;
  readonly isHostOnlyInputRequest: (
    request: Pick<
      ChatSendMessageRequest,
      | 'agentSenderProvenance'
      | 'nativeAutomationRunInputId'
      | 'watcherFired'
      | 'hiddenContext'
    >,
  ) => boolean;
  readonly isInputLedger: (value: unknown) => value is InputLedger;
  readonly dispatchHostQueuedWorktreeChatMessage: (
    request: ChatSendMessageRequest,
    origin: 'desktop' | 'portal',
    fromQueue: boolean,
    authorization?: AuthorizedChatDispatch,
    queueOptions?: ChatQueueDispatchOptions,
  ) => Promise<void>;
  readonly emitHostQueueForcedCancellation: (
    target: ChatQueueTarget,
    turnUserMessageId?: string,
  ) => Promise<void>;
  readonly ChatInputDeliveryCoordinator: new (
    repository: InputDeliveryRepository,
    sessionFor: SessionLookup,
    authorize: (
      target: ChatScopeKey & { tab: PersistedChatTab },
    ) => Promise<void>,
    onPickup: InputPickupObserver,
    resolveCwd: (target: Target) => Promise<string | undefined>,
    checkWatcherIngress: (
      request: ChatSendMessageRequest,
    ) => ReturnType<WatcherDeliveryIngressCheck>,
  ) => ChatInputDeliveryCoordinatorMembers;
}

export const QUEUE_PORT_MEMBERS = [
  'detachInputDelivery',
  'inputSettingsKey',
  'validOrdinaryContinuation',
  'observeTerminalInputDelivery',
  'retainedTerminalAgentInput',
  'retainedTerminalInput',
  'settleTerminalAgentImports',
  'checkWatcherDeliveryIngress',
  'getChatQueueService',
  'chatSendAdmissionCheck',
  'assertWorktreeChatSendNotSplitLocked',
  'inputRequestMatchesNonApprovalSettings',
  'inputRequestMatchesSettings',
  'inputSettingsKeyMatchesNonApproval',
  'isHostOnlyInputRequest',
  'isInputLedger',
  'dispatchHostQueuedWorktreeChatMessage',
  'emitHostQueueForcedCancellation',
] as const satisfies readonly (keyof QueuePort)[];

export const QUEUE_PORT_CLASSES = [
  'ChatInputDeliveryCoordinator',
] as const satisfies readonly (keyof QueuePort)[];

export type QueuePortMembersAreExhaustive = AssertTrue<
  PortMembersAreExhaustive<
    QueuePort,
    readonly [...typeof QUEUE_PORT_MEMBERS, ...typeof QUEUE_PORT_CLASSES]
  >
>;

export class QueuePortUnavailableError extends Error {
  readonly code = 'chat_host_queue_port_unavailable';

  constructor() {
    super('No queue port is installed for chat');
    this.name = 'QueuePortUnavailableError';
  }
}

export class QueuePortConflictError extends Error {
  readonly code = 'chat_host_queue_port_conflict';

  constructor() {
    super('A different queue port is already installed for chat');
    this.name = 'QueuePortConflictError';
  }
}

/** Installs the host's port once, as `installIntoChatSlot` does; returns its uninstall handle. */
export function installQueuePort(port: QueuePort): () => void {
  return installIntoChatSlot(queuePortState, port, {
    conflict: () => new QueuePortConflictError(),
  });
}

function installedQueuePort(): QueuePort {
  const port = queuePortState.installed;
  if (port === undefined) throw new QueuePortUnavailableError();
  return port;
}

export function detachInputDelivery(
  tab: PersistedChatTab,
  target: { projectId: string; worktreeId: string; chatId: string },
  createId: () => string,
): PersistedChatTab['inputDelivery'] {
  return installedQueuePort().detachInputDelivery(tab, target, createId);
}

export function inputSettingsKey(tab: PersistedChatTab): string {
  return installedQueuePort().inputSettingsKey(tab);
}

export function validOrdinaryContinuation(
  ledger: InputLedger,
  row: InputLedger['rows'][number],
): { attemptId: string; epoch: number } | undefined {
  return installedQueuePort().validOrdinaryContinuation(ledger, row);
}

export function observeTerminalInputDelivery(
  tab: PersistedChatTab,
  inputId: string,
  now: number,
  phase?: 'picked-up' | 'unknown',
): PersistedChatTab {
  return installedQueuePort().observeTerminalInputDelivery(
    tab,
    inputId,
    now,
    phase,
  );
}

export function retainedTerminalAgentInput(
  tab: PersistedChatTab,
  userMessageId: string,
): ChatSendMessageRequest | undefined {
  return installedQueuePort().retainedTerminalAgentInput(tab, userMessageId);
}

export function retainedTerminalInput(
  tab: PersistedChatTab,
  userMessageId: string,
): ChatSendMessageRequest | undefined {
  return installedQueuePort().retainedTerminalInput(tab, userMessageId);
}

export function settleTerminalAgentImports(
  tab: PersistedChatTab,
  messages: readonly PersistedChatMessage[],
  now: number,
): PersistedChatTab {
  return installedQueuePort().settleTerminalAgentImports(tab, messages, now);
}

export function checkWatcherDeliveryIngress(
  request: ChatLifecycleTarget & {
    watcherFired?: unknown;
    watcherDeliveryId?: string;
  },
): Promise<Awaited<ReturnType<WatcherDeliveryIngressCheck>>> {
  return installedQueuePort().checkWatcherDeliveryIngress(request);
}

export function getChatQueueService(): ChatQueueService {
  return installedQueuePort().getChatQueueService();
}

export function chatSendAdmissionCheck(
  target: ChatSendAdmissionTarget,
): ChatSendAdmissionCheck | undefined {
  return installedQueuePort().chatSendAdmissionCheck(target);
}

export function assertWorktreeChatSendNotSplitLocked(
  projectId: string,
  worktreeId: string,
): NonNullable<ReturnType<ResolveWorktreeTargetIdsFn>> {
  return installedQueuePort().assertWorktreeChatSendNotSplitLocked(
    projectId,
    worktreeId,
  );
}

export function inputRequestMatchesNonApprovalSettings(
  request: ChatSendMessageRequest,
  tab: PersistedChatTab,
): boolean {
  return installedQueuePort().inputRequestMatchesNonApprovalSettings(
    request,
    tab,
  );
}

export function inputRequestMatchesSettings(
  request: ChatSendMessageRequest,
  tab: PersistedChatTab,
  turn: TurnApproval,
  sessionApprovalMode: ApprovalMode | undefined,
  sessionApprovalRules: readonly ApprovalRule[] | undefined,
): boolean {
  return installedQueuePort().inputRequestMatchesSettings(
    request,
    tab,
    turn,
    sessionApprovalMode,
    sessionApprovalRules,
  );
}

export function inputSettingsKeyMatchesNonApproval(
  tab: PersistedChatTab,
  settingsKey: string,
): boolean {
  return installedQueuePort().inputSettingsKeyMatchesNonApproval(
    tab,
    settingsKey,
  );
}

export function isHostOnlyInputRequest(
  request: Pick<
    ChatSendMessageRequest,
    | 'agentSenderProvenance'
    | 'nativeAutomationRunInputId'
    | 'watcherFired'
    | 'hiddenContext'
  >,
): boolean {
  return installedQueuePort().isHostOnlyInputRequest(request);
}

export function isInputLedger(value: unknown): value is InputLedger {
  return installedQueuePort().isInputLedger(value);
}

export function dispatchHostQueuedWorktreeChatMessage(
  request: ChatSendMessageRequest,
  origin: 'desktop' | 'portal',
  fromQueue: boolean,
  authorization?: AuthorizedChatDispatch,
  queueOptions?: ChatQueueDispatchOptions,
): Promise<void> {
  return installedQueuePort().dispatchHostQueuedWorktreeChatMessage(
    request,
    origin,
    fromQueue,
    authorization,
    queueOptions,
  );
}

export function emitHostQueueForcedCancellation(
  target: ChatQueueTarget,
  turnUserMessageId?: string,
): Promise<void> {
  return installedQueuePort().emitHostQueueForcedCancellation(
    target,
    turnUserMessageId,
  );
}

export class ChatInputDeliveryCoordinator implements ChatInputDeliveryCoordinatorMembers {
  declare readonly action: (
    envelope: ChatCommandEnvelope,
    canCommit?: ChatPairingCheck,
    remoteInput?: boolean,
  ) => Promise<ChatCommandResult>;
  declare readonly capabilities: (
    target: Target,
  ) => Promise<ChatSteeringCapabilities | undefined>;
  declare readonly hasQueueCheck: (
    target: Target,
    rowId: string,
    commandId: string,
  ) => boolean;
  declare readonly holdsLiveQueueCheck: (
    target: Target,
    rowId: string,
    commandId: string,
  ) => boolean;
  declare readonly isRestoringSteer: (target: Target, rowId: string) => boolean;
  declare readonly observeWithResult: (
    target: Target,
    event: ChatInputDeliveryEvent,
    settlementFence?: PendingSubmitSettlementFence,
    historyFence?: HistoryResolutionFence,
  ) => Promise<InputDeliveryObservation>;
  declare readonly recover: (
    target: Target,
    observed?: InputLedger,
  ) => Promise<void>;
  declare readonly restoreWorkflowSteer: (
    target: Target,
    receipt: CommandReceipt,
    canCommit?: ChatPairingCheck,
  ) => Promise<'applied' | 'rejected' | 'not_found' | void>;
  declare readonly retryHeldSteerRestores: (target: Target) => Promise<void>;
  declare readonly scheduleHistoryResolution: (target: Target) => void;
  declare readonly settlePendingWorkflowSteer: (
    target: Target,
    receipt: CommandReceipt,
  ) => Promise<'applied' | 'rejected' | 'not_found'>;
  declare readonly settleRevokedQueueIntent: (
    target: Target,
    rowId: string,
    commandId: string,
  ) => Promise<void>;
  declare readonly settleUncheckedContinuation: (
    target: Target,
    rowId: string,
    continuation: { attemptId: string; epoch: number },
  ) => Promise<void>;
  declare readonly releaseSteerRestoration: (
    target: Target,
    rowId: string,
  ) => void;
  declare readonly steerGenerated: (
    request: ChatSendMessageRequest,
    queuedIds: () => string[],
    origin: 'desktop' | 'portal',
    allowSteering: boolean,
    canSteerNow?: () => boolean,
    onClaimed?: () => void,
  ) => Promise<GeneratedSteeringResult>;
  declare readonly steerQueued: (
    request: ChatSendMessageRequest,
    queuedIds: () => string[],
    receipt: SteerClaim,
    claimed: () => void,
    origin?: 'desktop' | 'portal',
    ordinaryFallback?: 'restore' | 'requeue',
    pairing?: SteerPairing,
  ) => Promise<boolean>;
  declare readonly steerQueuedGenerated: (
    request: ChatSendMessageRequest,
    queuedIds: () => string[],
    origin: 'desktop' | 'portal',
    canSteerNow: () => boolean,
    claimed: () => void,
  ) => Promise<GeneratedSteeringResult>;
  declare readonly stop: (
    target: Target,
    operation: () => Promise<void>,
    beforePublish?: () => void,
  ) => Promise<void>;

  constructor(
    repository: InputDeliveryRepository,
    sessionFor: SessionLookup,
    authorize: (
      target: ChatScopeKey & { tab: PersistedChatTab },
    ) => Promise<void>,
    onPickup: InputPickupObserver,
    resolveCwd: (target: Target) => Promise<string | undefined>,
    checkWatcherIngress: (
      request: ChatSendMessageRequest,
    ) => ReturnType<WatcherDeliveryIngressCheck>,
  ) {
    return new (installedQueuePort().ChatInputDeliveryCoordinator)(
      repository,
      sessionFor,
      authorize,
      onPickup,
      resolveCwd,
      checkWatcherIngress,
    );
  }

  /** With no port installed nothing is a coordinator, so `instanceof` answers false. */
  static [Symbol.hasInstance](
    value: unknown,
  ): value is ChatInputDeliveryCoordinator {
    const port = queuePortState.installed;
    return (
      port !== undefined && value instanceof port.ChatInputDeliveryCoordinator
    );
  }
}
