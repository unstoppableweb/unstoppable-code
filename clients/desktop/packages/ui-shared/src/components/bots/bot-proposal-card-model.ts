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
  | 'chat_archived'
  | 'instructions_changed'
  | 'instructions_too_long';

/** An instructions change: what it adds, replaces or removes (CAN-8696). */
export type BotProposalCardInstructionsEdit =
  | { readonly op: 'append'; readonly text: string }
  | {
      readonly op: 'replace';
      readonly find: string;
      readonly replaceWith: string;
    }
  | { readonly op: 'remove'; readonly find: string };

export interface BotProposalCardSource {
  readonly kind: 'create' | 'update' | 'instructions';
  readonly state: 'open' | 'accepted' | 'declined' | 'expired';
  readonly botName: string | null;
  readonly name?: string;
  readonly description?: string | null;
  readonly glyph?: BotGlyph;
  readonly pinsAdded: readonly string[];
  readonly pinsRemoved: readonly string[];
  readonly showInSidebar?: boolean;
  readonly pinnedToTop?: boolean;
  readonly instructions?: string;
  readonly instructionsEdit?: BotProposalCardInstructionsEdit;
  readonly expiresAt: string;
  readonly acceptInterrupted: boolean;
  readonly refusal: BotProposalCardRefusal | null;
  /**
   * CAN-8702: applied at once because the person chose not to be asked
   * again about this Bot's pin and sidebar changes.
   */
  readonly appliedWithoutAsking?: boolean;
  /**
   * CAN-8702: the changed Bot never takes "Don't ask again" (the default
   * Bot), so the card shows no checkbox.
   */
  readonly noStandingChoice?: boolean;
}

/** The card's own pending answer and the last failure not about the proposal. */
export interface BotProposalCardLocal {
  readonly pending: 'accept' | 'decline' | null;
  readonly error: 'try_again' | 'outcome_unknown' | 'unavailable' | null;
  /** CAN-8702: the "Don't ask again" checkbox, sent with Apply. */
  readonly dontAskAgain?: boolean;
}

/** The "Don't ask again" checkbox of a pins and sidebar card (CAN-8702). */
export interface BotProposalCardDontAskAgain {
  readonly label: string;
  readonly checked: boolean;
  readonly disabled: boolean;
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
  /**
   * A new Bot's description, shown as one plain line under its name without
   * a label (CAN-8707); null for changes to an existing Bot, which keep a
   * labelled Description row.
   */
  readonly summary: string | null;
  /** One sentence about the state; null while the proposal waits. */
  readonly message: string | null;
  readonly intent: 'neutral' | 'attention' | 'positive';
  /** Alternatives first, the primary last. Empty once answered. */
  readonly actions: readonly BotProposalCardAction[];
  /**
   * Shown with Apply on a card that only changes pins or sidebar placement
   * (CAN-8702); null on every other card, on the default Bot's, and once it
   * is answered.
   */
  readonly dontAskAgain: BotProposalCardDontAskAgain | null;
}

export const BOT_PROPOSAL_CARD_LABELS = {
  create: 'Create Bot',
  creating: 'Creating…',
  apply: 'Apply changes',
  applying: 'Applying…',
  notNow: 'Not now',
  tryAgain: 'Try again',
  tryingAgain: 'Trying again…',
  // CAN-8702: Sergii's wording on the ticket.
  dontAskAgain: "Don't ask again for pin and sidebar changes",
  appliedWithoutAsking:
    'Changes applied without asking. You can turn this off in Bot settings.',
  placementChangedMeanwhile:
    'This Bot changed while the changes were being applied. Apply them again.',
} as const;

/**
 * Whether a card only changes an existing Bot's pins or sidebar placement
 * (CAN-8702): it applies over the Bot as it is now and offers "Don't ask
 * again". A new name, description or avatar keeps the usual card.
 */
export function isBotProposalCardPlacementOnly(
  source: BotProposalCardSource,
): boolean {
  return (
    source.kind === 'update' &&
    source.name === undefined &&
    source.description === undefined &&
    source.glyph === undefined &&
    (source.pinsAdded.length > 0 ||
      source.pinsRemoved.length > 0 ||
      source.showInSidebar !== undefined ||
      source.pinnedToTop !== undefined)
  );
}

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
  instructions_changed:
    "The Bot's instructions changed after the proposal was made, so it can't be applied as written. Ask for a new proposal.",
  instructions_too_long:
    'This change would make the instructions longer than 200,000 characters. Ask for a shorter change.',
};

/**
 * Longest instructions text a card row shows; the rest is cut with an
 * ellipsis. Bot settings shows the instructions in full.
 */
export const BOT_PROPOSAL_CARD_TEXT_PREVIEW = 400;

function preview(text: string): string {
  const trimmed = text.trim();
  return trimmed.length <= BOT_PROPOSAL_CARD_TEXT_PREVIEW
    ? trimmed
    : `${trimmed.slice(0, BOT_PROPOSAL_CARD_TEXT_PREVIEW).trimEnd()}…`;
}

function instructionRows(
  edit: BotProposalCardInstructionsEdit,
): BotProposalCardRow[] {
  switch (edit.op) {
    case 'append':
      return [{ label: 'Add to instructions', value: preview(edit.text) }];
    case 'replace':
      return [
        { label: 'Replace', value: preview(edit.find) },
        { label: 'With', value: preview(edit.replaceWith) },
      ];
    case 'remove':
      return [{ label: 'Remove from instructions', value: preview(edit.find) }];
  }
}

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
  if (parts.length === 0) return null;
  const value = parts.join(', ');
  return `${value.charAt(0).toUpperCase()}${value.slice(1)}`;
}

function rows(source: BotProposalCardSource): BotProposalCardRow[] {
  if (source.kind === 'instructions')
    return source.instructionsEdit === undefined
      ? []
      : instructionRows(source.instructionsEdit);
  const result: BotProposalCardRow[] = [];
  if (source.kind === 'update' && source.name !== undefined)
    result.push({ label: 'New name', value: source.name });
  // A new Bot's description is the card's summary line, not a row.
  if (source.kind === 'update' && source.description !== undefined)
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
  // A new Bot shows in the sidebar, not at the top, unless asked otherwise;
  // that default needs no row (CAN-8707).
  const defaultPlacement =
    source.kind === 'create' &&
    source.showInSidebar !== false &&
    source.pinnedToTop !== true;
  const sidebar = defaultPlacement ? null : placement(source);
  if (sidebar !== null) result.push({ label: 'Sidebar', value: sidebar });
  if (source.kind === 'create' && source.instructions !== undefined)
    result.push({
      label: 'Instructions',
      value:
        source.instructions.trim() === ''
          ? 'No instructions'
          : preview(source.instructions),
    });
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
  const placementOnly = isBotProposalCardPlacementOnly(source);
  const dontAskAgain = (
    disabled: boolean,
  ): BotProposalCardDontAskAgain | null =>
    placementOnly && source.noStandingChoice !== true
      ? {
          label: BOT_PROPOSAL_CARD_LABELS.dontAskAgain,
          checked: local.dontAskAgain === true,
          disabled,
        }
      : null;
  const title = create
    ? (source.name ?? 'Bot proposal')
    : source.kind === 'instructions'
      ? `Instructions for ${source.botName ?? 'a Bot'}`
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
    summary:
      create &&
      typeof source.description === 'string' &&
      source.description.trim() !== ''
        ? source.description.trim()
        : null,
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
        dontAskAgain:
          source.acceptInterrupted || local.error === 'outcome_unknown'
            ? null
            : dontAskAgain(true),
      };
    case 'declining':
      return {
        ...base,
        message: null,
        intent: 'neutral',
        actions: [notNow(true), primary(false, true)],
        dontAskAgain: dontAskAgain(true),
      };
    case 'accepted':
      return {
        ...base,
        message: create
          ? 'Bot created.'
          : source.appliedWithoutAsking === true
            ? BOT_PROPOSAL_CARD_LABELS.appliedWithoutAsking
            : 'Changes applied.',
        intent: 'positive',
        actions: [],
        dontAskAgain: null,
      };
    case 'declined':
      return {
        ...base,
        message: create
          ? 'You chose Not now. No Bot was created.'
          : 'You chose Not now. Nothing changed.',
        intent: 'neutral',
        actions: [],
        dontAskAgain: null,
      };
    case 'expired':
      return {
        ...base,
        message: 'This proposal expired. Ask again for a new one.',
        intent: 'neutral',
        actions: [],
        dontAskAgain: null,
      };
    case 'unavailable':
      return {
        ...base,
        message: "This proposal can't be answered here.",
        intent: 'neutral',
        actions: [],
        dontAskAgain: null,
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
        dontAskAgain: null,
      };
    case 'refused': {
      const refusal = source.refusal ?? 'invalid_input';
      const closed = source.state !== 'open';
      // A pins and sidebar change rereads the Bot on every Apply, so a Bot
      // that changed during the last one can take the next (CAN-8702).
      const placementRetry = placementOnly && refusal === 'revision_conflict';
      const retry =
        !closed && (placementRetry || RETRYABLE_REFUSALS.has(refusal));
      return {
        ...base,
        message: placementRetry
          ? BOT_PROPOSAL_CARD_LABELS.placementChangedMeanwhile
          : REFUSAL_MESSAGES[refusal],
        intent: 'attention',
        actions: closed
          ? []
          : retry
            ? [notNow(false), primary(false, false)]
            : [notNow(false)],
        dontAskAgain: retry ? dontAskAgain(false) : null,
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
        dontAskAgain: dontAskAgain(false),
      };
  }
}
