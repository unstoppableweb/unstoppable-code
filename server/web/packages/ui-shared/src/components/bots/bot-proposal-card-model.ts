import type { BotGlyph } from '@canopy/protocol/bot-glyph';
import { firstMarkdownLine } from '../../lib/markdown-plain-text';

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
  | 'instructions_too_long'
  | 'unknown_routine'
  | 'not_own_routine'
  | 'routine_changed'
  | 'wake_check_secret'
  | 'wake_check_invisible'
  | 'wake_check_blank'
  | 'wake_check_too_long';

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
  readonly kind: 'create' | 'update' | 'instructions' | 'wake_check';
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
   * CAN-8702, CAN-8925: applied at once because the person chose not to be
   * asked again about this kind of change to this Bot.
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

/**
 * The kinds of change "Don't ask again" covers, per Bot (CAN-8702,
 * CAN-8925); mirrors the desktop's `BotProposalStandingScope`.
 */
export type BotProposalCardStandingScope =
  | 'placement'
  | 'instructions'
  | 'details';

/** The "Don't ask again" checkbox of a card (CAN-8702, CAN-8925). */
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

/**
 * Long text a card shows as one plain line (CAN-8925); the preview button
 * opens it in full, rendered as markdown.
 */
export interface BotProposalCardPreview {
  /** The icon button's accessible name, such as "Preview instructions". */
  readonly buttonLabel: string;
  readonly markdown: string;
}

export interface BotProposalCardRow {
  readonly label: string;
  /** One line of plain text; the card truncates it with an ellipsis. */
  readonly value: string;
  /** Present when the line leaves text out. */
  readonly preview?: BotProposalCardPreview;
}

export interface BotProposalCardAction {
  readonly label: string;
  readonly answer: 'accept' | 'decline';
  readonly disabled: boolean;
  readonly busy: boolean;
}

export interface BotProposalCardModel {
  readonly phase: BotProposalCardPhase;
  /**
   * `note`: one compact line for a proposal applied without asking
   * (CAN-8925), "Applied: instructions for Docs"; `card` otherwise.
   */
  readonly variant: 'card' | 'note';
  readonly title: string;
  readonly glyph: BotGlyph | null;
  readonly rows: readonly BotProposalCardRow[];
  /**
   * A new Bot's description, shown as one plain line under its name without
   * a label (CAN-8707); null for changes to an existing Bot, which keep a
   * labelled Description row.
   */
  readonly summary: string | null;
  /** The full description, when the summary line leaves text out. */
  readonly summaryPreview: BotProposalCardPreview | null;
  /**
   * The note's preview: the first long text of the change, so an applied
   * instructions change can still be read in full.
   */
  readonly notePreview: BotProposalCardPreview | null;
  /** One sentence about the state; null while the proposal waits. */
  readonly message: string | null;
  readonly intent: 'neutral' | 'attention' | 'positive';
  /** Alternatives first, the primary last. Empty once answered. */
  readonly actions: readonly BotProposalCardAction[];
  /**
   * Shown with Apply on a card whose change has one standing scope (CAN-8702,
   * CAN-8925); null on a new Bot's card, on a change mixing scopes, on the
   * default Bot's, and once it is answered.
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
  // CAN-8925: one checkbox per kind, worded like the CAN-8702 one.
  dontAskAgainInstructions: "Don't ask again for instruction changes",
  dontAskAgainDetails:
    "Don't ask again for name, description and avatar changes",
  appliedPrefix: 'Applied: ',
  placementChangedMeanwhile:
    'This Bot changed while the changes were being applied. Apply them again.',
} as const;

const DONT_ASK_AGAIN_LABELS: Record<BotProposalCardStandingScope, string> = {
  placement: BOT_PROPOSAL_CARD_LABELS.dontAskAgain,
  instructions: BOT_PROPOSAL_CARD_LABELS.dontAskAgainInstructions,
  details: BOT_PROPOSAL_CARD_LABELS.dontAskAgainDetails,
};

/**
 * Whether a card only changes an existing Bot's pins or sidebar placement
 * (CAN-8702): it applies over the Bot as it is now, so a Bot changed during
 * Apply can take Apply again.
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

/**
 * The kind of change a card's "Don't ask again" covers (CAN-8925), by the
 * same rule as main's `botProposalStandingScope`: an instructions change,
 * a pins and sidebar change, or a change of only the name, description and
 * avatar. A new Bot and a mixed change have none.
 */
export function botProposalCardStandingScope(
  source: BotProposalCardSource,
): BotProposalCardStandingScope | null {
  if (source.kind === 'instructions') return 'instructions';
  if (source.kind !== 'update') return null;
  if (isBotProposalCardPlacementOnly(source)) return 'placement';
  const placementFields =
    source.pinsAdded.length > 0 ||
    source.pinsRemoved.length > 0 ||
    source.showInSidebar !== undefined ||
    source.pinnedToTop !== undefined;
  const detailFields =
    source.name !== undefined ||
    source.description !== undefined ||
    source.glyph !== undefined;
  return detailFields && !placementFields ? 'details' : null;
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
  // CAN-9816: a wake check's routine, and rule R: the screen at Apply.
  unknown_routine:
    'This routine was deleted or no longer runs on this computer, so there is nothing to change.',
  not_own_routine:
    'This routine no longer belongs to this Bot, so the Bot can no longer change its wake check.',
  routine_changed:
    'This routine or its wake check changed after the proposal was made. Ask for a new proposal.',
  wake_check_secret:
    "This wake check can't be applied because it may hold a secret. Ask for a new proposal.",
  wake_check_invisible:
    "This wake check can't be applied because it holds hidden characters. Ask for a new proposal.",
  wake_check_blank:
    "This wake check can't be applied because it is empty. To remove a wake check, ask for a proposal that removes it.",
  wake_check_too_long:
    "This wake check can't be applied because it is longer than 20,000 characters. Ask for a shorter one.",
};

/**
 * A plain line longer than this may not fit the card's one line, so it gets
 * a preview button too.
 */
export const BOT_PROPOSAL_CARD_LINE_CHARS = 80;

/**
 * Long author-written text as one plain line (CAN-8925): its first line
 * that shows text, markdown removed. A preview carries the full text when
 * the line leaves anything out.
 */
function longText(
  label: string,
  text: string,
  buttonLabel: string,
): BotProposalCardRow {
  const trimmed = text.trim();
  const line = firstMarkdownLine(trimmed);
  const value = line === '' ? trimmed : line;
  return value !== trimmed || value.length > BOT_PROPOSAL_CARD_LINE_CHARS
    ? { label, value, preview: { buttonLabel, markdown: trimmed } }
    : { label, value };
}

function instructionRows(
  edit: BotProposalCardInstructionsEdit,
): BotProposalCardRow[] {
  switch (edit.op) {
    case 'append':
      return [
        longText('Add to instructions', edit.text, 'Preview instructions'),
      ];
    case 'replace':
      return [
        longText('Replace', edit.find, 'Preview the text it replaces'),
        longText('With', edit.replaceWith, 'Preview the new text'),
      ];
    case 'remove':
      return [
        longText(
          'Remove from instructions',
          edit.find,
          'Preview the text it removes',
        ),
      ];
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
    result.push(
      source.description === null || source.description.trim() === ''
        ? { label: 'Description', value: 'Remove the description' }
        : longText('Description', source.description, 'Preview description'),
    );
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
    result.push(
      source.instructions.trim() === ''
        ? { label: 'Instructions', value: 'No instructions' }
        : longText('Instructions', source.instructions, 'Preview instructions'),
    );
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
  const scope = botProposalCardStandingScope(source);
  const dontAskAgain = (
    disabled: boolean,
  ): BotProposalCardDontAskAgain | null =>
    scope !== null && source.noStandingChoice !== true
      ? {
          label: DONT_ASK_AGAIN_LABELS[scope],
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
  const cardRows = rows(source);
  const summaryRow =
    create &&
    typeof source.description === 'string' &&
    source.description.trim() !== ''
      ? longText('Description', source.description, 'Preview description')
      : null;
  const base = {
    phase,
    variant: 'card',
    title,
    glyph: create ? (source.glyph ?? { kind: 'default' }) : null,
    rows: cardRows,
    summary: summaryRow?.value ?? null,
    summaryPreview: summaryRow?.preview ?? null,
    notePreview:
      cardRows.find((row) => row.preview !== undefined)?.preview ??
      summaryRow?.preview ??
      null,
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
      // CAN-8925: applied without asking, it is one compact line.
      if (!create && source.appliedWithoutAsking === true)
        return {
          ...base,
          variant: 'note',
          title: `${BOT_PROPOSAL_CARD_LABELS.appliedPrefix}${title.charAt(0).toLowerCase()}${title.slice(1)}`,
          message: null,
          intent: 'positive',
          actions: [],
          dontAskAgain: null,
        };
      return {
        ...base,
        message: create ? 'Bot created.' : 'Changes applied.',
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
