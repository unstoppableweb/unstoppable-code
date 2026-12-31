import type { AgentTaskFoldState } from '@/lib/cloud/agent-task-fold';
import type {
  ConversationSendReceipt,
  ConversationChangedEvent,
  ConversationHistoryPage,
  ConversationMessage,
  ConversationSendInput,
  ConversationSnapshot,
  ConversationTurn,
} from '@/lib/cloud/conversation-v2-wire';
import {
  type ConversationBinding,
  type ConversationStreamFrame,
} from '../transport/conversation-v2-transport-contract';
import type { RemoteControlTurnTimerAutoRoutedModel } from '@canopy/protocol/remote-control/shell';
import type {
  CloudAgentTask,
  CloudCoreToolActivity,
} from '@/lib/cloud/core-wire';
import type { CloudBackgroundWork } from '@/lib/cloud/background-work-wire';
import type { KeptSettingsWarning } from '@/lib/cloud/kept-settings-warnings-wire';

export type ConversationV2Status =
  | 'empty'
  | 'cached'
  | 'ready'
  | 'recovering'
  | 'revoked';
export type ConversationV2Attachment = 'detached' | 'attaching' | 'attached';
export type DeliveryStatus =
  | 'queued'
  | 'posting'
  | 'accepted'
  | 'uncertain'
  | 'failed';

export interface DeliveryOutboxEntry {
  readonly clientRequestId: string;
  readonly input: ConversationSendInput & { readonly requestId?: string };
  readonly status: DeliveryStatus;
  readonly enqueuedAtMs: number;
  readonly attempts: number;
  readonly acceptedStateVersion?: string;
  readonly acceptedTurnId?: string;
  readonly acceptedMessageId?: string;
  readonly nextAttemptAtMs?: number;
  readonly lastError?: string;
  readonly lastErrorCode?: string;
  readonly lastErrorStatus?: number;
  readonly editHeld?: true;
}

export interface QuarantinedLegacyDelivery {
  readonly clientRequestId: string;
  readonly reason: 'uncertain';
}

export interface ProvisionalConversationOutput {
  readonly sourceKey: string;
  readonly turnId: string;
  readonly userMessageId: string;
  readonly inferenceRunId: string;
  readonly executionGeneration: number;
  readonly nextStreamIndex: number;
  readonly text: string;
  readonly reasoning: string;
}

export interface ConversationV2Recovery {
  readonly generation: number;
  readonly reason: 'version-gap' | 'server-required' | 'buffer-overflow';
  readonly buffered: readonly ConversationChangedEvent[];
}

export interface ConversationV2SnapshotError {
  readonly message: string;
  readonly retryable: boolean;
}

export interface ConversationBackgroundWorkState {
  readonly cap: boolean;
  readonly hold: boolean;
  readonly holdPreview?: boolean;
  readonly work: CloudBackgroundWork | null;
}

export interface ConversationWakeParked {
  readonly reason: string;
  readonly since: string;
}

export interface ConversationV2State {
  readonly agentTaskLive: AgentTaskFoldState;
  readonly wakeParked?: ConversationWakeParked | null;
  readonly binding: ConversationBinding;
  readonly status: ConversationV2Status;
  readonly stateVersion: string | null;
  readonly queuedEditHoldSupported: boolean;
  readonly queuedEditHoldUnsupportedVersion?: string;
  readonly backgroundWork?: ConversationBackgroundWorkState;
  readonly keptSettingsWarnings?: readonly KeptSettingsWarning[];
  readonly sessionStatus: ConversationSnapshot['sessionStatus'] | 'UNKNOWN';
  readonly messages: readonly ConversationMessage[];
  readonly turns: readonly ConversationTurn[];
  readonly toolActivity: readonly CloudCoreToolActivity[];
  readonly sharedSince: string | null | undefined;
  readonly actor: ConversationSnapshot['actor'];
  readonly turnAuthors: Readonly<
    Record<
      string,
      {
        readonly userId: string;
        readonly name: string;
        readonly image?: string;
      }
    >
  >;
  readonly autoRoutingByTurnId: Readonly<
    Record<string, RemoteControlTurnTimerAutoRoutedModel>
  >;
  readonly pendingTurnCount: number;
  readonly historyIncomplete?: boolean;
  readonly hasMoreHistory: boolean;
  readonly historyCursor: string | null;
  readonly historySnapshotStateVersion: string | null;
  readonly eventAfter: string | null;
  readonly streamResume: string | null;
  readonly lastStreamToken: string | null;
  readonly attachment: ConversationV2Attachment;
  readonly provisional: ProvisionalConversationOutput | null;
  readonly streamedAgentActivityTurnId?: string;
  readonly outbox: readonly DeliveryOutboxEntry[];
  readonly quarantinedLegacyDeliveries: readonly QuarantinedLegacyDelivery[];
  readonly recovery: ConversationV2Recovery | null;
  readonly continuation: {
    readonly sourceSessionId: string;
    readonly status: 'in_flight' | 'failed';
  } | null;
  readonly recoveryBufferLimit: number;
  readonly snapshotError: ConversationV2SnapshotError | null;
  readonly persistenceError: string | null;
}

export type ConversationV2Event =
  | {
      readonly type: 'editHold.unsupported';
      readonly binding: ConversationBinding;
      readonly stateVersion: string;
    }
  | {
      readonly type: 'snapshot.install';
      readonly binding: ConversationBinding;
      readonly snapshot: ConversationSnapshot;
      readonly cached?: boolean;
      readonly lastStreamTokenAtRequest?: string | null;
    }
  | {
      readonly type: 'snapshot.failed';
      readonly binding: ConversationBinding;
      readonly message: string;
      readonly retryable: boolean;
    }
  | {
      readonly type: 'snapshot.retry';
      readonly binding: ConversationBinding;
    }
  | {
      readonly type: 'changed.receive';
      readonly binding: ConversationBinding;
      readonly event: ConversationChangedEvent;
    }
  | {
      readonly type: 'history.install';
      readonly binding: ConversationBinding;
      readonly page: ConversationHistoryPage;
    }
  | {
      readonly type: 'tasks.reconciled';
      readonly binding: ConversationBinding;
      readonly tasks: readonly CloudAgentTask[];
    }
  | {
      readonly type: 'delivery.enqueue';
      readonly clientRequestId: string;
      readonly input: ConversationSendInput;
      readonly nowMs: number;
    }
  | { readonly type: 'delivery.start'; readonly clientRequestId: string }
  | {
      readonly type: 'delivery.preflightAbandoned';
      readonly clientRequestId: string;
      readonly message: string;
    }
  | {
      readonly type: 'delivery.cancelPreflight';
      readonly clientRequestId: string;
    }
  | {
      readonly type: 'delivery.accepted';
      readonly binding: ConversationBinding;
      readonly clientRequestId: string;
      readonly receipt: ConversationSendReceipt;
      readonly observedMessageIds?: ReadonlySet<string>;
    }
  | {
      readonly type: 'delivery.observed';
      readonly messageIds: ReadonlySet<string>;
    }
  | {
      readonly type: 'delivery.failed';
      readonly binding: ConversationBinding;
      readonly clientRequestId: string;
      readonly uncertain: boolean;
      readonly message: string;
      readonly code?: string;
      readonly status?: number;
      readonly retryable?: boolean;
      readonly retryAfterMs?: number;
      readonly nowMs?: number;
    }
  | {
      readonly type: 'delivery.rebound';
      readonly binding: ConversationBinding;
      readonly clientRequestId: string;
    }
  | {
      readonly type: 'delivery.rejectedTerminal';
      readonly binding: ConversationBinding;
      readonly clientRequestId: string;
    }
  | { readonly type: 'delivery.retry'; readonly clientRequestId: string }
  | {
      readonly type: 'delivery.edit';
      readonly clientRequestId: string;
      readonly content: unknown;
    }
  | {
      readonly type: 'delivery.retargetCreditHeld';
      readonly modelDefinitionId: string;
    }
  | {
      readonly type: 'delivery.setEditHold';
      readonly clientRequestId: string;
      readonly held: boolean;
    }
  | { readonly type: 'delivery.cancel'; readonly clientRequestId: string }
  | {
      readonly type: 'delivery.reorder';
      readonly clientRequestId: string;
      readonly beforeClientRequestId: string | null;
    }
  | { readonly type: 'stream.frame'; readonly frame: ConversationStreamFrame }
  | {
      readonly type: 'recovery.required';
      readonly binding: ConversationBinding;
    }
  | {
      readonly type: 'attachment.attaching';
      readonly binding: ConversationBinding;
    }
  | {
      readonly type: 'attachment.attached';
      readonly binding: ConversationBinding;
    }
  | {
      readonly type: 'attachment.detached';
      readonly binding: ConversationBinding;
    }
  | { readonly type: 'binding.revoked'; readonly binding: ConversationBinding }
  | {
      readonly type: 'continuation.start';
      readonly binding: ConversationBinding;
      readonly sourceSessionId: string;
    }
  | {
      readonly type: 'continuation.failed';
      readonly binding: ConversationBinding;
      readonly message: string;
      readonly retryAtMs?: number;
    }
  | {
      readonly type: 'binding.replace';
      readonly binding: ConversationBinding;
      readonly quarantinedLegacyDeliveries?: readonly QuarantinedLegacyDelivery[];
    }
  | { readonly type: 'persistence.failed'; readonly message: string };

export interface ConversationV2InitialOptions {
  readonly recoveryBufferLimit?: number;
}
