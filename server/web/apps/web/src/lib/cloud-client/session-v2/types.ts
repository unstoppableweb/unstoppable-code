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
  /** Core's id for the accepted message: its transcript row retires the send (CAN-6509). */
  readonly acceptedMessageId?: string;
  readonly nextAttemptAtMs?: number;
  readonly lastError?: string;
  readonly lastErrorCode?: string;
  readonly lastErrorStatus?: number;
  /**
   * This tab paused the delivery while its queued row is being edited.
   * Transient and per tab: never persisted or adopted from a sibling.
   */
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

/** Background work of a session (agentic-core REG-3081, B1 and W12). */
export interface ConversationBackgroundWorkState {
  /** `backgroundWorkCap`: the report and Keep running apply. */
  readonly cap: boolean;
  /** `backgroundWorkHold`: queued turns may wait for background work. */
  readonly hold: boolean;
  /**
   * `backgroundWorkHoldPreview`: each queued turn says whether Core would hold
   * it now, and which settings differ (`ConversationTurn.backgroundWorkHold`).
   */
  readonly holdPreview?: boolean;
  /** Live background work; null when none runs. */
  readonly work: CloudBackgroundWork | null;
}

/** Why Core stopped starting wake turns, and since when (REG-3078 B8). */
export interface ConversationWakeParked {
  readonly reason: string;
  readonly since: string;
}

export interface ConversationV2State {
  readonly agentTaskLive: AgentTaskFoldState;
  /**
   * Core paused wake turns (null: not paused). Undefined until a snapshot
   * from a Core that reports it; never restored from the cache.
   */
  readonly wakeParked?: ConversationWakeParked | null;
  readonly binding: ConversationBinding;
  readonly status: ConversationV2Status;
  readonly stateVersion: string | null;
  readonly queuedEditHoldSupported: boolean;
  readonly queuedEditHoldUnsupportedVersion?: string;
  /**
   * Core's background work report and the capabilities that gate its UI.
   * Undefined until a snapshot from a Core that reports them; never restored
   * from the cache.
   */
  readonly backgroundWork?: ConversationBackgroundWorkState;
  /** Held messages the user ran now on the background work's settings. */
  readonly keptSettingsWarnings?: readonly KeptSettingsWarning[];
  readonly sessionStatus: ConversationSnapshot['sessionStatus'] | 'UNKNOWN';
  readonly messages: readonly ConversationMessage[];
  readonly turns: readonly ConversationTurn[];
  /**
   * Durable tool activity from the snapshot plus live `tool.call` /
   * `tool.result` frames, oldest first. Tool results are event rows, not
   * message rows, so this is the only place a projected tool call finds them.
   */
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
  /** Earlier messages are unavailable, including when this read has no rows. */
  readonly historyIncomplete?: boolean;
  readonly hasMoreHistory: boolean;
  readonly historyCursor: string | null;
  readonly historySnapshotStateVersion: string | null;
  readonly eventAfter: string | null;
  readonly streamResume: string | null;
  readonly lastStreamToken: string | null;
  readonly attachment: ConversationV2Attachment;
  readonly provisional: ProvisionalConversationOutput | null;
  /** Preserves streamed work when a failed turn replaces it with a canned reply. */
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
      /** Task rows read from Core's task list (reconciliation, CAN-5279). */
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
      /** The web core transcript's ids, seen while the send was posting (CAN-6509). */
      readonly observedMessageIds?: ReadonlySet<string>;
    }
  | {
      /**
       * The messages the chat's web core transcript holds (CAN-6509): an
       * accepted send whose message is among them has landed.
       */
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
      /**
       * Accepted on the chat's new session (REG-3022 C3): delivered, so no
       * error, but this binding cannot see the turn; it stays `uncertain`
       * (never sent again) until the new session's snapshot retires it.
       */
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
      /**
       * The chat moved onto a model that needs no credits (CAN-7502): the
       * credit-refused rows and the rows queued behind them send on it.
       */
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
      /** Set when the refusal is a wait: the queue stays and retries then. */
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
