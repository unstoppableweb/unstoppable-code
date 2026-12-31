import type { BotGlyph } from '@canopy/protocol/bot-glyph';
import {
  botProposalPartNames,
  botProposalSavedSentence,
  type BotProposalSavedPart,
} from '@canopy/protocol/canopy-core/core';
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

/**
 * A wake check change (CAN-9816): the proposed command verbatim (null
 * removes it), and the check it replaces. `previousCommand` is null when
 * there was none or it is not shown; `previousCommandHidden` says which, and
 * is null too once the change is applied or the proposal is closed (rule V).
 */
export interface BotProposalCardWakeCheck {
  readonly routineName: string | null;
  readonly command: string | null;
  /** The routine had a check when the proposal read it. */
  readonly replacesCheck: boolean;
  readonly previousCommand: string | null;
  readonly previousCommandHidden: 'secret' | 'changed' | null;
}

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
  /** CAN-9952: a new Bot's brief, sent as its first message on accept. */
  readonly brief?: string;
  /** CAN-9952: where the brief is, once the Bot was created. */
  readonly briefState?: 'pending' | 'sent' | 'not_delivered' | 'unknown';
  readonly instructionsEdit?: BotProposalCardInstructionsEdit;
  readonly wakeCheck?: BotProposalCardWakeCheck;
  readonly expiresAt: string;
  readonly acceptInterrupted: boolean;
  readonly refusal: BotProposalCardRefusal | null;
  /**
   * Applied at once because the person's Always allow covers it (CAN-9953).
   */
  readonly appliedWithoutAsking?: boolean;
  /** CAN-9953: whether that change can be undone here, or was. */
  readonly undo?: 'available' | 'undone';
  /** CAN-9953: the host offers Always allow on this card. */
  readonly offersAlwaysAllow?: boolean;
  /** CAN-9953: the Bot a create made without a card. */
  readonly createdBotId?: string;
  /** CAN-9969: what a change that was only partly applied did. */
  readonly savedPart?: BotProposalSavedPart;
}

/** The card's own pending answer and the last failure not about the proposal. */
export interface BotProposalCardLocal {
  readonly pending: 'accept' | 'decline' | 'undo' | null;
  readonly error:
    | 'try_again'
    | 'outcome_unknown'
    | 'unavailable'
    | 'undo_changed'
    | 'undo_gone'
    | null;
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
 * opens it in full, rendered as markdown. Text that is sent as a message once
 * the person applies (CAN-9952) is `verbatim` instead: markdown can hide
 * part of it, such as an unused link definition.
 */
export type BotProposalCardPreview = {
  /** The icon button's accessible name, such as "Preview instructions". */
  readonly buttonLabel: string;
} & ({ readonly markdown: string } | { readonly verbatim: string });

export interface BotProposalCardRow {
  readonly label: string;
  /**
   * One line of plain text; the card truncates it with an ellipsis. A
   * `command` row instead shows every character, wrapped, in monospace.
   */
  readonly value: string;
  /** Present when the line leaves text out. */
  readonly preview?: BotProposalCardPreview;
  /** A shell command shown verbatim (CAN-9816): never truncated. */
  readonly command?: true;
}

export interface BotProposalCardAction {
  readonly label: string;
  /** `always_allow`: accept, and turn on Always allow (CAN-9953). */
  readonly answer: 'accept' | 'always_allow' | 'decline';
  readonly disabled: boolean;
  readonly busy: boolean;
}

export interface BotProposalCardModel {
  readonly phase: BotProposalCardPhase;
  /**
   * `note`: one compact line for a proposal applied without asking
   * (CAN-8925), "Applied: instructions for Docs", or "Undone: …" once the
   * person took it back (CAN-9953); `card` otherwise.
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
  /** What Always allow covers; null where the card doesn't offer it. */
  readonly alwaysAllowHint: string | null;
  /**
   * CAN-9953: the note's Undo, or Open settings for a Bot created without a
   * card; on a closed card, Undo for the part that was saved (CAN-9969).
   * Null when neither is offered.
   */
  readonly undo: {
    readonly label: string;
    /** Names what it takes back: a chat may show several. */
    readonly accessibleLabel: string;
    readonly busy: boolean;
  } | null;
}

export const BOT_PROPOSAL_CARD_LABELS = {
  create: 'Create Bot',
  creating: 'Creating…',
  apply: 'Apply changes',
  applying: 'Applying…',
  notNow: 'Not now',
  tryAgain: 'Try again',
  tryingAgain: 'Trying again…',
  // CAN-9953: the consent on a Bot's and a routine's card. It must say it
  // covers every Bot: the card it is on is about one.
  alwaysAllow: 'Always allow',
  alwaysAllowHint:
    'Always allow covers most changes to all your Bots and their routines, not just this one. Turn it off in Settings › Permissions.',
  openSettings: 'Open settings',
  appliedPrefix: 'Applied: ',
  // CAN-9953: taking back a change that applied without asking.
  undonePrefix: 'Undone: ',
  undo: 'Undo',
  undoChanged:
    "Changed since, so it wasn't undone. Edit this Bot in its settings.",
  undoGone: 'This change can no longer be undone.',
  undoFailed: "Couldn't finish undoing this. Select Undo again.",
  // CAN-9816: what a routine's wake check does, in the card's words.
  wakeCheckEffect:
    'Runs before each scheduled run. If it exits non-zero, the run is skipped.',
  wakeCheckRemoved: 'The routine runs on its schedule without a check.',
  // The replaced check is shown only after the secret screen (rule S).
  wakeCheckHiddenSecret: 'Not shown because it may hold a secret.',
  wakeCheckHiddenChanged: "Not shown because the routine's wake check changed.",
  // CAN-9969: a new Bot that was created without all it was proposed with.
  finishInSettings: "Finish it in the Bot's settings.",
  placementChangedMeanwhile:
    'This Bot changed while the changes were being applied. Apply them again.',
} as const;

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

/** CAN-9952: an accepted new Bot's sentence, by where its brief is. */
const BRIEF_MESSAGES = {
  none: 'Bot created.',
  pending: 'Bot created. Sending its first message…',
  sent: "Bot created. It's working on its first message.",
  not_delivered: "Bot created, but its first message wasn't delivered.",
  unknown:
    'Bot created. Check its chat to see whether its first message arrived.',
} as const;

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

/** A new Bot's brief: the line as any long text, the preview exact. */
function briefRow(brief: string): BotProposalCardRow {
  const { label, value, preview } = longText(
    'First message',
    brief,
    'Preview first message',
  );
  return preview === undefined
    ? { label, value }
    : {
        label,
        value,
        preview: { buttonLabel: preview.buttonLabel, verbatim: brief },
      };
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

/**
 * The replaced check's row value: the command verbatim, or why it is not
 * shown; null when the routine had none.
 */
function previousWakeCheckRow(
  check: BotProposalCardWakeCheck,
  label: string,
): BotProposalCardRow | null {
  if (check.previousCommand !== null)
    return { label, value: check.previousCommand, command: true };
  if (check.previousCommandHidden === null) return null;
  return {
    label,
    value:
      check.previousCommandHidden === 'secret'
        ? BOT_PROPOSAL_CARD_LABELS.wakeCheckHiddenSecret
        : BOT_PROPOSAL_CARD_LABELS.wakeCheckHiddenChanged,
  };
}

/** A wake check's rows (CAN-9816): every shown command verbatim. */
function wakeCheckRows(check: BotProposalCardWakeCheck): BotProposalCardRow[] {
  const removed = check.command === null;
  const previous = previousWakeCheckRow(
    check,
    removed ? 'Remove wake check' : 'Replaces',
  );
  if (check.command === null)
    return [
      ...(previous === null ? [] : [previous]),
      {
        label: 'What it does',
        value: BOT_PROPOSAL_CARD_LABELS.wakeCheckRemoved,
      },
    ];
  return [
    {
      label: check.replacesCheck ? 'New wake check' : 'Add wake check',
      value: check.command,
      command: true,
    },
    ...(previous === null ? [] : [previous]),
    { label: 'What it does', value: BOT_PROPOSAL_CARD_LABELS.wakeCheckEffect },
  ];
}

function rows(source: BotProposalCardSource): BotProposalCardRow[] {
  if (source.kind === 'wake_check')
    return source.wakeCheck === undefined
      ? []
      : wakeCheckRows(source.wakeCheck);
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
  if (source.kind === 'create' && source.brief !== undefined)
    result.push(briefRow(source.brief));
  return result;
}

/**
 * What a change applied without asking changed (CAN-9953), such as
 * "description and avatar"; never the new text itself.
 */
function changedFields(source: BotProposalCardSource): string {
  const placementFields =
    source.showInSidebar !== undefined || source.pinnedToTop !== undefined;
  const fields = [
    ...(source.kind === 'instructions' ? ['instructions'] : []),
    ...(source.name !== undefined ? ['name'] : []),
    ...(source.description !== undefined ? ['description'] : []),
    ...(source.glyph !== undefined ? ['avatar'] : []),
    ...(source.pinsAdded.length > 0 || source.pinsRemoved.length > 0
      ? ['pins']
      : []),
    ...(placementFields ? ['sidebar placement'] : []),
  ];
  return joinChangedFields(fields);
}

/** "name", "name and prompt", "name, schedule and prompt". */
export function joinChangedFields(fields: readonly string[]): string {
  const last = fields.at(-1) ?? 'changes';
  const rest = fields.slice(0, -1);
  return rest.length === 0 ? last : `${rest.join(', ')} and ${last}`;
}

/** The note's sentence after an Undo that didn't go through. */
function undoMessage(error: BotProposalCardLocal['error']): string | null {
  switch (error) {
    case null:
      return null;
    case 'undo_changed':
      return BOT_PROPOSAL_CARD_LABELS.undoChanged;
    case 'undo_gone':
      return BOT_PROPOSAL_CARD_LABELS.undoGone;
    default:
      return BOT_PROPOSAL_CARD_LABELS.undoFailed;
  }
}

/** Undo, unless it was refused for good: gone until the chat is read again. */
function undoButton(
  source: BotProposalCardSource,
  local: BotProposalCardLocal,
  fields: string,
): BotProposalCardModel['undo'] {
  const message = undoMessage(local.error);
  return source.undo === 'available' &&
    (message === null || message === BOT_PROPOSAL_CARD_LABELS.undoFailed)
    ? {
        label: BOT_PROPOSAL_CARD_LABELS.undo,
        accessibleLabel: `${BOT_PROPOSAL_CARD_LABELS.undo} ${fields}`,
        busy: local.pending === 'undo',
      }
    : null;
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
  const offersAlwaysAllow = source.offersAlwaysAllow === true;
  const title = create
    ? (source.name ?? 'Bot proposal')
    : source.kind === 'instructions'
      ? `Instructions for ${source.botName ?? 'a Bot'}`
      : source.kind === 'wake_check'
        ? `Wake check for ${source.wakeCheck?.routineName ?? 'a routine'}`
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
  /** The waiting card's buttons, Always allow only where it is offered. */
  const answers = (
    busy: boolean,
    disabled: boolean,
  ): Pick<BotProposalCardModel, 'actions' | 'alwaysAllowHint'> => ({
    actions: [
      notNow(disabled),
      ...(offersAlwaysAllow
        ? [
            {
              label: BOT_PROPOSAL_CARD_LABELS.alwaysAllow,
              answer: 'always_allow' as const,
              disabled,
              busy: false,
            },
          ]
        : []),
      primary(busy, disabled),
    ],
    alwaysAllowHint: offersAlwaysAllow
      ? BOT_PROPOSAL_CARD_LABELS.alwaysAllowHint
      : null,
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
    alwaysAllowHint: null,
    undo: null,
  } as const;
  // CAN-9969: a card for a change that was only partly applied says so in
  // every state that says anything, never that nothing changed.
  const part = source.savedPart;
  const saved =
    part === undefined
      ? null
      : botProposalSavedSentence(part, source.undo === 'undone');
  const afterSaved = (message: string): string =>
    saved === null ? message : `${saved} ${message}`;
  // The saved part's Undo, once the card is closed, and why it didn't work.
  const undoError =
    saved !== null && source.undo === 'available'
      ? undoMessage(local.error)
      : null;
  const closed = (
    message: string,
    intent: BotProposalCardModel['intent'] = 'neutral',
  ): Pick<BotProposalCardModel, 'message' | 'intent' | 'actions' | 'undo'> => ({
    message: undoError === null ? message : `${message} ${undoError}`,
    intent: undoError === null ? intent : 'attention',
    actions: [],
    undo:
      part === undefined
        ? null
        : undoButton(source, local, botProposalPartNames(part.saved)),
  });
  switch (phase) {
    case 'accepting':
      // Both disabled while the answer is out, so a second click sends nothing.
      return {
        ...base,
        message: null,
        intent: 'neutral',
        ...(source.acceptInterrupted || local.error === 'outcome_unknown'
          ? {
              actions: [
                {
                  label: BOT_PROPOSAL_CARD_LABELS.tryingAgain,
                  answer: 'accept',
                  disabled: true,
                  busy: true,
                },
              ],
            }
          : answers(true, true)),
      };
    case 'declining':
      return {
        ...base,
        message: null,
        intent: 'neutral',
        ...answers(false, true),
      };
    case 'accepted':
      // CAN-8925: applied without asking, it is one compact line. A new Bot
      // has no undo: deleting it stays in its settings (CAN-9953).
      if (create && source.appliedWithoutAsking === true) {
        const name = source.name ?? 'a Bot';
        return {
          ...base,
          variant: 'note',
          title: `${BOT_PROPOSAL_CARD_LABELS.appliedPrefix}new Bot ${name}`,
          message: null,
          intent: 'positive',
          actions: [],
          undo:
            source.createdBotId === undefined
              ? null
              : {
                  label: BOT_PROPOSAL_CARD_LABELS.openSettings,
                  accessibleLabel: `Open settings for ${name}`,
                  busy: false,
                },
        };
      }
      if (source.appliedWithoutAsking === true) {
        const undone = source.undo === 'undone';
        const fields = changedFields(source);
        const message = undone ? null : undoMessage(local.error);
        return {
          ...base,
          variant: 'note',
          title: `${
            undone
              ? BOT_PROPOSAL_CARD_LABELS.undonePrefix
              : BOT_PROPOSAL_CARD_LABELS.appliedPrefix
          }${fields} for ${source.botName ?? 'a Bot'}`,
          message,
          intent: message === null ? 'positive' : 'attention',
          actions: [],
          undo: undoButton(source, local, fields),
        };
      }
      return {
        ...base,
        message: create
          ? BRIEF_MESSAGES[source.briefState ?? 'none']
          : 'Changes applied.',
        intent:
          create &&
          (source.briefState === 'not_delivered' ||
            source.briefState === 'unknown')
            ? 'attention'
            : 'positive',
        actions: [],
      };
    case 'declined':
      return {
        ...base,
        ...closed(
          `You chose Not now. ${
            saved ?? (create ? 'No Bot was created.' : 'Nothing changed.')
          }`,
        ),
      };
    case 'expired':
      return {
        ...base,
        ...closed(
          afterSaved('This proposal expired. Ask again for a new one.'),
        ),
      };
    case 'unavailable':
      return {
        ...base,
        message: afterSaved("This proposal can't be answered here."),
        intent: 'neutral',
        actions: [],
      };
    case 'outcome_unknown':
      return {
        ...base,
        message: saved
          ? `${saved} Try again to finish: it won't be applied twice.`
          : create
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
      const final = source.state !== 'open';
      // A pins and sidebar change rereads the Bot on every Apply, so a Bot
      // that changed during the last one can take the next (CAN-8702).
      const placementRetry = placementOnly && refusal === 'revision_conflict';
      const retry =
        !final && (placementRetry || RETRYABLE_REFUSALS.has(refusal));
      const message =
        // A Bot that was created needs no new proposal.
        create && part !== undefined && part.saved.length > 0 && !final
          ? `${saved} ${BOT_PROPOSAL_CARD_LABELS.finishInSettings}`
          : afterSaved(
              placementRetry
                ? BOT_PROPOSAL_CARD_LABELS.placementChangedMeanwhile
                : REFUSAL_MESSAGES[refusal],
            );
      return {
        ...base,
        message,
        intent: 'attention',
        ...(final
          ? closed(message, 'attention')
          : retry
            ? answers(false, false)
            : { actions: [notNow(false)] }),
      };
    }
    case 'open':
      return {
        ...base,
        message:
          local.error === 'try_again'
            ? afterSaved("Your answer wasn't saved. Try again.")
            : saved,
        intent: local.error === 'try_again' ? 'attention' : 'neutral',
        ...answers(false, false),
      };
  }
}
