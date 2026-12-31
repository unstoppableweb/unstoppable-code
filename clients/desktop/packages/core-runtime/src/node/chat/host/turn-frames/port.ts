import type { AgentProviderType } from '@canopy/protocol/agent-providers';

import type { ChatScopeKey } from '../queue/port';

/**
 * One provider frame of a running agent turn, on its way into chat state
 * (CAN-6995). Shaped after the desktop chat state's provider event input, so
 * that service satisfies the port as it is; only portable members cross, never
 * a callback or an in-process commit hook.
 */
export interface ChatTurnFrame extends ChatScopeKey {
  readonly chatId: string;
  /** The provider's frame, unparsed; chat state's reducer reads it. */
  readonly data: unknown;
  readonly providerType?: AgentProviderType;
  /** The frame's idempotency id in chat state's commit order. */
  readonly mutationId?: string;
  readonly source?: 'provider' | 'terminal';
  /** The user message that opened the turn this frame belongs to. */
  readonly turnUserMessageId?: string;
  /** Set for a Bot-rules turn: the user message that opened it (BOTS-05). */
  readonly botTurnOpeningMessageId?: string;
}

/**
 * What chat state did with a frame it ingested: `applied` committed a
 * canonical change; `activity-only` committed nothing but is still a live
 * event; `not-applied` is a duplicate, stale-turn or rejected frame that must
 * not be delivered.
 */
export const CHAT_TURN_FRAME_INGEST_OUTCOMES = [
  'applied',
  'activity-only',
  'not-applied',
] as const;
export type ChatTurnFrameIngestOutcome =
  (typeof CHAT_TURN_FRAME_INGEST_OUTCOMES)[number];

/** Why a sink took a frame without ingesting it into chat state. */
export const CHAT_TURN_FRAME_NOT_INGESTED_REASONS = [
  /** No chat state store is composed in this host (CAN-9199 S6b-4b). */
  'chat_state_not_composed',
] as const;
export type ChatTurnFrameNotIngestedReason =
  (typeof CHAT_TURN_FRAME_NOT_INGESTED_REASONS)[number];

export type ChatTurnFrameIngestResult =
  | { readonly outcome: ChatTurnFrameIngestOutcome }
  | {
      readonly outcome: 'not_ingested';
      readonly reason: ChatTurnFrameNotIngestedReason;
      /** Whether the frame still went out live on `core.events`. */
      readonly published: boolean;
    };

/**
 * Where an agent turn's provider frames go: chat state's durable ingest, and
 * the live push. A sink never drops a frame silently: it answers each one
 * with a typed result, in the order it was given them.
 */
export interface ChatTurnFrameSink {
  ingestProviderEventWithResult: (
    frame: ChatTurnFrame,
  ) => Promise<ChatTurnFrameIngestResult>;
}

/** The `core.events` family turn frames are published in. */
export const CORE_CHAT_TURN_EVENT_FAMILY = 'core.chat.turn';
/**
 * One live turn frame, scoped `{ workspaceId, worktreeId, chatId }`; its
 * payload is the frame's portable members, `sequence` (per sink, from 1) and
 * `data` (JSON).
 */
export const CORE_CHAT_TURN_FRAME_EVENT = 'core.chat.turn.frame';
