import type { QueuedEditHoldClient } from './session-v2/edit-hold-client';
import type { AgentTaskFoldState } from '@/lib/cloud/agent-task-fold';
import type { CloudChatAgentWork } from '@canopy/app-state/core-cowork';
import type {
  CloudAgentTask,
  CloudCoreToolActivity,
} from '@/lib/cloud/core-wire';
import type {
  ConversationHostIdentity,
  ConversationPresentation,
  ConversationPresentationSource,
  ConversationProjectedMessage,
} from '@canopy/app-core/conversation';
import type {
  ConversationCommandInput,
  ConversationMessage,
  ConversationSendInput,
  ConversationSnapshot,
  ConversationTurn,
} from '@/lib/cloud/conversation-v2-wire';
import {
  type ConversationBinding,
  type ConversationRead,
  type ConversationStreamFrame,
} from './transport/conversation-v2-transport-contract';
import type {
  ConversationV2Recovery,
  ConversationV2SnapshotError,
  ConversationWakeParked,
  DeliveryOutboxEntry,
  ProvisionalConversationOutput,
  QuarantinedLegacyDelivery,
} from './session-v2/types';
import type { ConversationBackgroundWorkState } from './session-v2/types';
import type {
  ChatWatcherFiredInfo,
  SettingsHeldChange,
} from '@canopy/protocol/remote-control/shell';
import type { AgentSentInfo } from '@canopy/protocol/remote-control/shell/external-agent-sender';

/** A queued entry as the web core snapshot serves it (CAN-6509), read for display. */
export interface WebCoreQueuedEntry {
  readonly turnId: string;
  readonly clientRequestId: string;
  readonly messageId: string;
  readonly queueOrder: string;
  readonly revision?: number;
  readonly enqueuedAtMs: number;
  readonly text: string;
  readonly promptSource: 'human' | 'automated';
  /** As Core stored it: a cloud chat sender names Core's project id. */
  readonly agentSent?: AgentSentInfo;
  readonly watcherFired?: ChatWatcherFiredInfo;
  readonly hasAttachments: boolean;
  readonly waitingReason?: string;
  readonly restartHeldChanges?: readonly SettingsHeldChange[];
  /** A wake turn Core started for background work, never the user's prompt. */
  readonly wake?: true;
}

/** The chat's queue from its web core thread, in Core's queue order. */
export interface WebCoreQueue {
  /** The Core session read: its state version counts apart from another's. */
  readonly sessionId: string;
  readonly stateVersion: string;
  readonly entries: readonly WebCoreQueuedEntry[];
}

export interface ResolvedConversationHostBinding extends ConversationHostIdentity {
  readonly coreSessionId: string;
  readonly protocolVersion: 1 | 2;
  readonly bindingGeneration: number;
}

export interface ConversationTranscriptRow {
  readonly canonical: ConversationMessage;
  readonly projected: readonly ConversationProjectedMessage[];
  readonly projectionIssue?: string;
}

export interface ConversationActiveExecution {
  readonly turnId: string;
  readonly userMessageId: string;
  readonly assistantMessageId: string | null;
  readonly clientRequestId: string;
  readonly inferenceRunId: string | null;
  readonly executionGeneration: number | null;
  readonly startedAtMs: number | null;
}

export interface ConversationPresentationView extends ConversationPresentation {
  readonly agentTasks?: AgentTaskFoldState;
  /** Core paused wake turns; absent when Core does not report it. */
  readonly wakeParked?: ConversationWakeParked | null;
  readonly binding: ResolvedConversationHostBinding | null;
  readonly stateVersion: string | null;
  readonly queuedEditHoldSupported?: boolean;
  /** Core's background work report; absent when Core reports none. */
  readonly backgroundWork?: ConversationBackgroundWorkState;
  readonly sharedSince?: string | null;
  readonly actor?: ConversationSnapshot['actor'];
  readonly transcript: readonly ConversationTranscriptRow[];
  readonly provisional: ProvisionalConversationOutput | null;
  /**
   * The streaming turn's durable tool events, which no durable message
   * carries yet: what a page that attaches mid-turn redraws its rows from.
   */
  readonly provisionalToolActivity?: readonly CloudCoreToolActivity[];
  readonly activeExecution: ConversationActiveExecution | null;
  readonly running: boolean;
  readonly localDeliveries: readonly DeliveryOutboxEntry[];
  readonly acceptedQueuedTurns: readonly ConversationTurn[];
  readonly queuedMessages: readonly ConversationMessage[];
  /**
   * The queue the chat's web core thread last read (CAN-6509); null once it
   * has none. Used over the store's when read at its state version or later.
   */
  readonly webCoreQueue?: WebCoreQueue | null;
  readonly quarantinedLegacyDeliveries: readonly QuarantinedLegacyDelivery[];
  readonly recovery: ConversationV2Recovery | null;
  readonly snapshotError: ConversationV2SnapshotError | null;
  /** Why the last older page failed to read, apart from the snapshot's (CAN-6924). */
  readonly olderPageError?: ConversationV2SnapshotError | null;
  readonly persistenceError: string | null;
  readonly attachment: 'detached' | 'attaching' | 'attached';
  readonly hasMoreHistory: boolean;
  readonly historyCursor: string | null;
  readonly draft: string;
  readonly error: string | null;
}

export interface ConversationPresentationRouting {
  readonly identity: ConversationHostIdentity;
  readonly draft: string;
  readonly userMessageIdFor?: (clientRequestId: string) => string | undefined;
}

export interface ConversationHostSideEffect {
  readonly binding: ResolvedConversationHostBinding;
  readonly event: ConversationStreamFrame['event'];
  readonly streamToken?: string;
  readonly payload: unknown;
}

export type ConversationSendCommand = Omit<
  ConversationSendInput,
  'clientRequestId' | 'retryUncertain' | 'deliveryRetry'
> & { readonly requestId?: string };

export interface ConversationBindingCommands {
  createEditHold(turnId: string, onLost: () => void): QueuedEditHoldClient;
  send(input: ConversationSendCommand): string;
  retry(clientRequestId: string): void;
  editDelivery(clientRequestId: string, content: unknown): void;
  /** Credit-held and queued rows send on this model (CAN-7502). */
  retargetCreditHeldDeliveries(modelDefinitionId: string): void;
  setDeliveryEditLock(clientRequestId: string, locked: boolean): void;
  cancelDelivery(clientRequestId: string): void;
  reorderDelivery(
    clientRequestId: string,
    beforeClientRequestId: string | null,
  ): void;
  command(
    turnId: string,
    operation: 'edit' | 'cancel' | 'promote',
    input: ConversationCommandInput,
  ): Promise<void>;
  loadOlder(): Promise<void>;
}

export interface ConversationHostAdapter extends ConversationBindingCommands {
  readonly protocolVersion: 1 | 2;
  /** Folds task rows read from Core's task list; v1 adapters have no fold. */
  applyAgentTasks?(tasks: readonly CloudAgentTask[]): void;
  /** Retires accepted sends the web core transcript holds; v1 adapters have none. */
  observeTranscriptMessageIds?(messageIds: ReadonlySet<string>): void;
  /** The web core thread's session for an adapter bound from it (CAN-6509). */
  observeWebCoreSession?(session: WebCoreSessionFacts | null): void;
  readWebCoreSnapshot?(work?: CloudChatAgentWork): void;
  /** Reads a failed snapshot again now: the history notice's Try again (CAN-6924). */
  retrySnapshot?(): void;
  /** Clears an older page's failure: its notice was dismissed (CAN-6924). */
  dismissOlderPageError?(): void;
  /** Whether rebinding now strands no delivery or edit; v1 adapters never hand over. */
  readyForHandover?(): boolean;
  whenReadyForHandover?(): Promise<void>;
  start(): Promise<void>;
  getSnapshot(): ConversationPresentationView;
  subscribe(listener: () => void): () => void;
  setDraft(text: string): void;
  getDraft(): string;
  quarantinedForHandover(): readonly QuarantinedLegacyDelivery[];
  revokeAccount(): Promise<void>;
  dispose(): void;
}

/** What an adapter bound from a web core thread reads of its session (CAN-6509). */
export interface WebCoreSessionFacts {
  readonly runtimeStatus: string;
  readonly activeTurnId?: string | null;
}

export interface ConversationHostAdapterContext {
  readonly identity: ConversationHostIdentity;
  readonly binding: ConversationBinding;
  readonly quarantinedLegacyDeliveries: readonly QuarantinedLegacyDelivery[];
  readonly isAccountAuthorized?: () => boolean;
  readonly observeSideEffect: (frame: ConversationStreamFrame) => void;
  /**
   * The adapter's binding is behind the chat: the server accepted a turn on
   * the chat's new current session. The resource follows the chat's thread.
   */
  readonly onSessionRebound?: () => void;
  /** Set when the binding is the session the chat's web core thread named (CAN-6509). */
  readonly webCoreSession?: WebCoreSessionFacts;
  /** A first open's first snapshot, read while its account activated (CAN-6863). */
  readonly firstSnapshot?: ConversationRead;
}

export type ConversationHostAdapterFactory = (
  context: ConversationHostAdapterContext,
) => ConversationHostAdapter;

export interface ConversationHostBindingResource
  extends
    ConversationBindingCommands,
    ConversationPresentationSource<ConversationPresentationView> {
  rediscover(): Promise<void>;
  replaceIdentity(identity: ConversationHostIdentity): Promise<void>;
  dispose(): void;
  revokeAccount(): Promise<void>;
  subscribeSideEffects(
    listener: (effect: ConversationHostSideEffect) => void,
  ): () => void;
  setDraft(text: string): void;
  getDraft(): string;
  /** Folds task rows read from Core's task list into the bound chat. */
  applyAgentTasks?(tasks: readonly CloudAgentTask[]): void;
  /** Retires accepted sends the chat's web core transcript holds (CAN-6509). */
  observeTranscriptMessageIds?(messageIds: ReadonlySet<string>): void;
  /** The chat's queue from its web core thread, for the view (CAN-6509). */
  observeWebCoreQueue?(queue: WebCoreQueue | null): void;
  /**
   * The thread's agent tasks changed (CAN-6509), or it reported the chat's
   * agent work, read only when the view does not show it (CAN-6746).
   */
  readWebCoreSnapshot?(work?: CloudChatAgentWork): void;
  /** Reads a failed snapshot again now: the history notice's Try again (CAN-6924). */
  retrySnapshot?(): void;
  /** Clears an older page's failure: its notice was dismissed (CAN-6924). */
  dismissOlderPageError?(): void;
}
