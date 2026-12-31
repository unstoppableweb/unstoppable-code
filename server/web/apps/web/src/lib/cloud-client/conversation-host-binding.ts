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

export interface WebCoreQueuedEntry {
  readonly turnId: string;
  readonly clientRequestId: string;
  readonly messageId: string;
  readonly queueOrder: string;
  readonly revision?: number;
  readonly enqueuedAtMs: number;
  readonly text: string;
  readonly promptSource: 'human' | 'automated';
  readonly agentSent?: AgentSentInfo;
  readonly watcherFired?: ChatWatcherFiredInfo;
  readonly hasAttachments: boolean;
  readonly waitingReason?: string;
  readonly restartHeldChanges?: readonly SettingsHeldChange[];
  readonly wake?: true;
}

export interface WebCoreQueue {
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
  readonly wakeParked?: ConversationWakeParked | null;
  readonly binding: ResolvedConversationHostBinding | null;
  readonly stateVersion: string | null;
  readonly queuedEditHoldSupported?: boolean;
  readonly backgroundWork?: ConversationBackgroundWorkState;
  readonly sharedSince?: string | null;
  readonly actor?: ConversationSnapshot['actor'];
  readonly transcript: readonly ConversationTranscriptRow[];
  readonly provisional: ProvisionalConversationOutput | null;
  readonly provisionalToolActivity?: readonly CloudCoreToolActivity[];
  readonly activeExecution: ConversationActiveExecution | null;
  readonly running: boolean;
  readonly localDeliveries: readonly DeliveryOutboxEntry[];
  readonly acceptedQueuedTurns: readonly ConversationTurn[];
  readonly queuedMessages: readonly ConversationMessage[];
  readonly webCoreQueue?: WebCoreQueue | null;
  readonly quarantinedLegacyDeliveries: readonly QuarantinedLegacyDelivery[];
  readonly recovery: ConversationV2Recovery | null;
  readonly snapshotError: ConversationV2SnapshotError | null;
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
  applyAgentTasks?(tasks: readonly CloudAgentTask[]): void;
  observeTranscriptMessageIds?(messageIds: ReadonlySet<string>): void;
  observeWebCoreSession?(session: WebCoreSessionFacts | null): void;
  readWebCoreSnapshot?(work?: CloudChatAgentWork): void;
  retrySnapshot?(): void;
  dismissOlderPageError?(): void;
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
  readonly onSessionRebound?: () => void;
  readonly webCoreSession?: WebCoreSessionFacts;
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
  applyAgentTasks?(tasks: readonly CloudAgentTask[]): void;
  observeTranscriptMessageIds?(messageIds: ReadonlySet<string>): void;
  observeWebCoreQueue?(queue: WebCoreQueue | null): void;
  readWebCoreSnapshot?(work?: CloudChatAgentWork): void;
  retrySnapshot?(): void;
  dismissOlderPageError?(): void;
}
