import type { AgentProviderType } from '@canopy/protocol/agent-providers';

import type { ChatScopeKey } from '../queue/port';

export interface ChatTurnFrame extends ChatScopeKey {
  readonly chatId: string;
  readonly data: unknown;
  readonly providerType?: AgentProviderType;
  readonly mutationId?: string;
  readonly source?: 'provider' | 'terminal';
  readonly turnUserMessageId?: string;
  readonly botTurnOpeningMessageId?: string;
}

export const CHAT_TURN_FRAME_INGEST_OUTCOMES = [
  'applied',
  'activity-only',
  'not-applied',
] as const;
export type ChatTurnFrameIngestOutcome =
  (typeof CHAT_TURN_FRAME_INGEST_OUTCOMES)[number];

export const CHAT_TURN_FRAME_NOT_INGESTED_REASONS = [
  'chat_state_not_composed',
] as const;
export type ChatTurnFrameNotIngestedReason =
  (typeof CHAT_TURN_FRAME_NOT_INGESTED_REASONS)[number];

export type ChatTurnFrameIngestResult =
  | { readonly outcome: ChatTurnFrameIngestOutcome }
  | {
      readonly outcome: 'not_ingested';
      readonly reason: ChatTurnFrameNotIngestedReason;
      readonly published: boolean;
    };

export interface ChatTurnFrameSink {
  ingestProviderEventWithResult: (
    frame: ChatTurnFrame,
  ) => Promise<ChatTurnFrameIngestResult>;
}

export const CORE_CHAT_TURN_EVENT_FAMILY = 'core.chat.turn';
export const CORE_CHAT_TURN_FRAME_EVENT = 'core.chat.turn.frame';
