import type { BotGlyph } from '@canopy/protocol/bot-glyph';

/**
 * What the Bot proposal card shows (CAN-8133), derived only from the
 * proposal record the host reads and the answer this card is sending. Pure,
 * so a reopened chat and its golden see the same state the record holds.
 *
 * Structurally the desktop's `BotProposalView` (`@canopy/desktop-shared`);
 * this package keeps its own copy so it stays free of desktop types.
 */
export type BotProposalCardRefusal =
  | 'name_conflict'
  | 'revision_conflict'
  | 'unknown_bot'
  | 'unknown_project'
  | 'default_bot_protected'
  | 'invalid_input'
  | 'chat_archived';

export interface BotProposalCardSource {
  readonly kind: 'create' | 'update';
  readonly state: 'open' | 'accepted' | 'declined' | 'expired';
  readonly botName: string | null;
  readonly name?: string;
  readonly description?: string | null;
  readonly glyph?: BotGlyph;
  readonly pinsAdded: readonly string[];
  readonly pinsRemoved: readonly string[];
  readonly showInSidebar?: boolean;
  readonly pinnedToTop?: boolean;
  readonly expiresAt: string;
  readonly acceptInterrupted: boolean;
  readonly refusal: BotProposalCardRefusal | null;
}

/** The card's own pending answer and the last failure not about the proposal. */
export interface BotProposalCardLocal {
  readonly pending: 'accept' | 'decline' | null;
  readonly error: 'try_again' | 'outcome_unknown' | 'unavailable' | null;
}

export type BotProposalCardPhase =
  | 'open'
  | 'accepting'
  | 'declining'
  | 'accepted'
  | 'declined'
  | 'expired'
  | 'refused'
  | 'outcome_unknown'
  | 'unavailable';

export interface BotProposalCardRow {
  readonly label: string;
  readonly value: string;
}

export interface BotProposalCardAction {
  readonly label: string;
  readonly answer: 'accept' | 'decline';
  readonly disabled: boolean;
  readonly busy: boolean;
}

export interface BotProposalCardModel {
  readonly phase: BotProposalCardPhase;
  readonly title: string;
  readonly glyph: BotGlyph | null;
  readonly rows: readonly BotProposalCardRow[];
  /** One sentence about the state; null while the proposal waits. */
  readonly message: string | null;
  readonly intent: 'neutral' | 'attention' | 'positive';
  /** Alternatives first, the primary last. Empty once answered. */
  readonly actions: readonly BotProposalCardAction[];
}

export const BOT_PROPOSAL_CARD_LABELS = {
  create: 'Create Bot',
  creating: 'Creating…',
  apply: 'Apply changes',
  applying: 'Applying…',
  notNow: 'Not now',
  tryAgain: 'Try again',
  tryingAgain: 'Trying again…',
} as const;

const REFUSAL_MESSAGES: Record<BotProposalCardRefusal, string> = {
  name_conflict:
    'A Bot with this name already exists. Rename that Bot, or ask for a different name.',
  revision_conflict:
    'This Bot changed after the proposal was made. Ask for a new proposal.',
  unknown_bot: 'This Bot was deleted, so there is nothing to change.',
  unknown_project:
    'A project in this proposal is no longer available. Ask for a new proposal.',
  default_bot_protected: "This change isn't available for the default Bot.",
  invalid_input: "This proposal can't be applied. Ask for a new proposal.",
  chat_archived:
    "This chat is archived, so the proposal can't be used. Ask again in an open chat.",
};

/** Refusals another click can get past once the person fixes the cause. */
const RETRYABLE_REFUSALS: ReadonlySet<BotProposalCardRefusal> = new Set([
  'name_conflict',
  'unknown_project',
]);

function placement(source: BotProposalCardSource): string | null {
  const parts: string[] = [];
  if (source.showInSidebar === true) parts.push('Show in the sidebar');
  if (source.showInSidebar === false) parts.push('Hide from the sidebar');
  if (source.pinnedToTop === true) parts.push('keep at the top');
  if (source.pinnedToTop === false) parts.push('not at the top');
  return parts.length === 0 ? null : parts.join(', ');
}

function rows(source: BotProposalCardSource): BotProposalCardRow[] {
  const result: BotProposalCardRow[] = [];
  if (source.kind === 'update' && source.name !== undefined)
    result.push({ label: 'New name', value: source.name });
  if (source.description !== undefined)
    result.push({
      label: 'Description',
      value:
        source.description === null || source.description === ''
          ? 'Remove the description'
          : source.description,
    });
  if (source.kind === 'update' && source.glyph !== undefined)
    result.push({ label: 'Avatar', value: 'New avatar' });
  if (source.pinsAdded.length > 0)
    result.push({
      label: source.kind === 'create' ? 'Pinned to' : 'Pin to',
      value: source.pinsAdded.join(', '),
    });
  if (source.pinsRemoved.length > 0)
    result.push({ label: 'Unpin from', value: source.pinsRemoved.join(', ') });
  const sidebar = placement(source);
  if (sidebar !== null) result.push({ label: 'Sidebar', value: sidebar });
  return result;
}

function phaseOf(
  source: BotProposalCardSource,
  local: BotProposalCardLocal,
  nowMs: number,
): BotProposalCardPhase {
  if (local.pending === 'accept') return 'accepting';
  if (local.pending === 'decline') return 'declining';
  if (source.state === 'accepted') return 'accepted';
  if (source.state === 'declined') return 'declined';
  if (source.state === 'expired')
    return source.refusal === 'chat_archived' ? 'refused' : 'expired';
  if (source.acceptInterrupted || local.error === 'outcome_unknown')
    return 'outcome_unknown';
  // Lapsed since it was read; main marks it expired on its next read.
  if (Date.parse(source.expiresAt) <= nowMs) return 'expired';
  if (local.error === 'unavailable') return 'unavailable';
  if (source.refusal !== null) return 'refused';
  return 'open';
}

/** The card for one proposal; `nowMs` decides only a lapsed expiry. */
export function deriveBotProposalCardModel(
  source: BotProposalCardSource,
  local: BotProposalCardLocal,
  nowMs: number,
): BotProposalCardModel {
  const create = source.kind === 'create';
  const phase = phaseOf(source, local, nowMs);
  const title = create
    ? (source.name ?? 'Bot proposal')
    : `Changes to ${source.botName ?? 'a Bot'}`;
  const primary = (
    busy: boolean,
    disabled: boolean,
  ): BotProposalCardAction => ({
    label: busy
      ? create
        ? BOT_PROPOSAL_CARD_LABELS.creating
        : BOT_PROPOSAL_CARD_LABELS.applying
      : create
        ? BOT_PROPOSAL_CARD_LABELS.create
        : BOT_PROPOSAL_CARD_LABELS.apply,
    answer: 'accept',
    disabled,
    busy,
  });
  const notNow = (disabled: boolean): BotProposalCardAction => ({
    label: BOT_PROPOSAL_CARD_LABELS.notNow,
    answer: 'decline',
    disabled,
    busy: false,
  });
  const base = {
    phase,
    title,
    glyph: create ? (source.glyph ?? { kind: 'default' }) : null,
    rows: rows(source),
  } as const;
  switch (phase) {
    case 'accepting':
      // Both disabled while the answer is out, so a second click sends nothing.
      return {
        ...base,
        message: null,
        intent: 'neutral',
        actions:
          source.acceptInterrupted || local.error === 'outcome_unknown'
            ? [
                {
                  label: BOT_PROPOSAL_CARD_LABELS.tryingAgain,
                  answer: 'accept',
                  disabled: true,
                  busy: true,
                },
              ]
            : [notNow(true), primary(true, true)],
      };
    case 'declining':
      return {
        ...base,
        message: null,
        intent: 'neutral',
        actions: [notNow(true), primary(false, true)],
      };
    case 'accepted':
      return {
        ...base,
        message: create ? 'Bot created.' : 'Changes applied.',
        intent: 'positive',
        actions: [],
      };
    case 'declined':
      return {
        ...base,
        message: create
          ? 'You chose Not now. No Bot was created.'
          : 'You chose Not now. Nothing changed.',
        intent: 'neutral',
        actions: [],
      };
    case 'expired':
      return {
        ...base,
        message: 'This proposal expired. Ask again for a new one.',
        intent: 'neutral',
        actions: [],
      };
    case 'unavailable':
      return {
        ...base,
        message: "This proposal can't be answered here.",
        intent: 'neutral',
        actions: [],
      };
    case 'outcome_unknown':
      return {
        ...base,
        message: create
          ? "It isn't known whether the Bot was saved. Try again to finish: it won't create a second Bot."
          : "It isn't known whether the changes were saved. Try again to finish: they won't be applied twice.",
        intent: 'attention',
        actions: [
          {
            label: BOT_PROPOSAL_CARD_LABELS.tryAgain,
            answer: 'accept',
            disabled: false,
            busy: false,
          },
        ],
      };
    case 'refused': {
      const refusal = source.refusal ?? 'invalid_input';
      const closed = source.state !== 'open';
      return {
        ...base,
        message: REFUSAL_MESSAGES[refusal],
        intent: 'attention',
        actions: closed
          ? []
          : RETRYABLE_REFUSALS.has(refusal)
            ? [notNow(false), primary(false, false)]
            : [notNow(false)],
      };
    }
    case 'open':
      return {
        ...base,
        message:
          local.error === 'try_again'
            ? "Your answer wasn't saved. Try again."
            : null,
        intent: local.error === 'try_again' ? 'attention' : 'neutral',
        actions: [notNow(false), primary(false, false)],
      };
  }
}
