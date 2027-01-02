import type { LocalComposerPress } from './local-composer-press';
import type {
  CoreChatTurnBilling,
  VoiceBridgeIdentity,
} from '@canopy/protocol/canopy-core';
import type { ChatSendMessageRequest } from '@canopy/desktop-shared/types';
import type { ChatQueueCommandResult } from '@canopy/core-runtime/node/chat/host/queue/port';

export type MainHostedTurnOutcome =
  | 'completed'
  | 'failed'
  | 'abandoned'
  | 'interrupted'
  | 'withdrawn'
  | 'cancelled';

export interface MainHostedTurnTarget {
  readonly remoteBridge?: VoiceBridgeIdentity;
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
  readonly userMessageId: string;
}

export interface MainHostedTurnClaimFields {
  readonly title?: string;
  readonly instructionsSnapshot?: string;
  readonly modelOverride?: ChatSendMessageRequest['model'];
  readonly automationLineage?: { readonly executionContext: string };
  readonly consumedPendingSystemInstructionIds?: readonly string[];
  readonly stagedPrompt?: { readonly original_text: string };
  readonly claimsChatStart?: boolean | 'defer';
  readonly commandResult?: ChatQueueCommandResult;
  readonly automationStartBanner?: boolean;
  readonly constituentUserMessageIds?: readonly string[];
}

export interface MainHostedProviderFrame {
  readonly data: unknown;
  readonly source?: 'provider' | 'terminal';
  readonly providerType?: ChatSendMessageRequest['providerType'];
  readonly mutationId: string;
  readonly turnUserMessageId?: string;
  readonly botTurnOpeningMessageId?: string;
  readonly explicitStop?: unknown;
  readonly onCommitQueued?: () => void;
}

export type MainHostedIngestOutcome =
  | 'applied'
  | 'activity-only'
  | 'not-applied';

export interface MainHostedInputDelivery {
  readonly localComposer?: LocalComposerPress;
  readonly remoteBridge?: VoiceBridgeIdentity;
  readonly pairedBilling?: () => Promise<CoreChatTurnBilling | undefined>;
  readonly kind: 'steer' | 'queue_pickup';
  readonly request: ChatSendMessageRequest;
  readonly taken?: boolean;
  readonly assertDeliverable?: () => void;
}

export type MainHostedDroppedKind =
  | 'before_claim'
  | 'before_handoff'
  | 'earlier_reply'
  | 'after_end'
  | 'unlisted'
  | 'turn_diff'
  | 'host_only'
  | 'explicit_stop'
  | 'chat_start'
  | 'staged_prompt'
  | 'input_delivery'
  | 'delegation'
  | 'auto_archive';

export interface MainHostedChatEvent {
  readonly chatId: string;
  readonly data: unknown;
  readonly sequenceNamespace?: string;
  readonly sequence: number;
  readonly turnUserMessageId?: string;
  readonly botTurnOpeningMessageId?: string;
  readonly providerType?: ChatSendMessageRequest['providerType'];
  readonly source?: 'provider' | 'terminal';
  readonly onCommitQueued?: () => void;
}
