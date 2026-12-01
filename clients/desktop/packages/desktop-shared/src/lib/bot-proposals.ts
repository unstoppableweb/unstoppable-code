import type { BotGlyph } from '@canopy/protocol/bot-glyph';

/**
 * The Bot proposal card's window route (CAN-8133). An agent proposes a Bot
 * change with bots.propose; this window reads the proposal and sends the
 * person's answer. Nothing here is reachable from an agent, Remote Control,
 * the web or the CLI.
 */

/**
 * Definite refusals of an accept the person can act on. Anything else
 * (storage, unreadable chat state, Bots off) is not about the proposal.
 */
export const BOT_PROPOSAL_REFUSAL_REASONS = [
  'name_conflict',
  'revision_conflict',
  'unknown_bot',
  'unknown_project',
  'default_bot_protected',
  'invalid_input',
  'chat_archived',
] as const;
export type BotProposalRefusalReason =
  (typeof BOT_PROPOSAL_REFUSAL_REASONS)[number];

/** A proposal as its card shows it; built by main from the record. */
export interface BotProposalView {
  proposalId: string;
  kind: 'create' | 'update';
  state: 'open' | 'accepted' | 'declined' | 'expired';
  /** The changed Bot's current name; null for a create or a deleted Bot. */
  botName: string | null;
  /** Fields the proposal sets; an update lists only what it changes. */
  name?: string;
  description?: string | null;
  glyph?: BotGlyph;
  /** Display names of the projects pinned and unpinned. */
  pinsAdded: string[];
  pinsRemoved: string[];
  showInSidebar?: boolean;
  pinnedToTop?: boolean;
  expiresAt: string;
  /** An accept started and its outcome is not known; Try again finishes it. */
  acceptInterrupted: boolean;
  /** Why the last accept was refused, while it still applies. */
  refusal: BotProposalRefusalReason | null;
}

/** Reads one proposal for the card in the chat that made it. */
export interface BotProposalGetRequest {
  chatId: string;
  proposalId: string;
}

/** The person's answer from the card in the chat that made it. */
export interface BotProposalAnswerRequest {
  chatId: string;
  proposalId: string;
  answer: 'accept' | 'decline';
}

/**
 * `view` is the proposal after the answer (null when it is gone or Bots are
 * off). `error` is a failure that is not about the proposal: `try_again`
 * nothing changed; `outcome_unknown` the Bot may have been written and Try
 * again finishes it; `unavailable` the proposal can't be answered here.
 */
export interface BotProposalAnswerResponse {
  view: BotProposalView | null;
  error: 'try_again' | 'outcome_unknown' | 'unavailable' | null;
}

export interface BotProposalsApi {
  get(request: BotProposalGetRequest): Promise<BotProposalView | null>;
  answer(request: BotProposalAnswerRequest): Promise<BotProposalAnswerResponse>;
}

export interface BotsEventsApi {
  /**
   * Called after main commits a Bot registry change while Bots is on, from
   * any writer (the proposal card, an agent action, Primary provisioning).
   * Carries nothing: listeners re-read `core.bots.list`. Returns an
   * unsubscribe function.
   */
  onChanged(listener: () => void): () => void;
}
