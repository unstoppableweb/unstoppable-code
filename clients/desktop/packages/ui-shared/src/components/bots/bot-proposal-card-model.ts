import type { BotGlyph } from '@canopy/protocol/bot-glyph';
import {
  botProposalPartNames,
  botProposalSavedSentence,
  type BotProposalSavedPart,
} from '@canopy/protocol/canopy-core/core';
import { firstMarkdownLine } from '../../lib/markdown-plain-text';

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
  | 'wake_check_too_long'
  | 'unknown_browser_profile'
  | 'browser_profile_agent_access_off'
  | 'browser_profile_not_created';

export interface BotProposalCardBrowserProfile {
  readonly choice: 'own' | 'named' | 'new' | 'per_task';
  readonly profileName: string | null;
  readonly profileUnchecked?: true;
  readonly newProfileKept?: true;
}

export interface BotProposalCardWakeCheck {
  readonly routineName: string | null;
  readonly command: string | null;
  readonly replacesCheck: boolean;
  readonly previousCommand: string | null;
  readonly previousCommandHidden: 'secret' | 'changed' | null;
}

export type BotProposalCardInstructionsEdit =
  | { readonly op: 'append'; readonly text: string }
  | {
      readonly op: 'replace';
      readonly find: string;
      readonly replaceWith: string;
    }
  | { readonly op: 'remove'; readonly find: string };

export interface BotProposalCardSource {
  readonly kind:
    | 'create'
    | 'update'
    | 'instructions'
    | 'wake_check'
    | 'browser_profile';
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
  readonly brief?: string;
  readonly briefState?: 'pending' | 'sent' | 'not_delivered' | 'unknown';
  readonly instructionsEdit?: BotProposalCardInstructionsEdit;
  readonly wakeCheck?: BotProposalCardWakeCheck;
  readonly browserProfile?: BotProposalCardBrowserProfile;
  readonly expiresAt: string;
  readonly acceptInterrupted: boolean;
  readonly refusal: BotProposalCardRefusal | null;
  readonly appliedWithoutAsking?: boolean;
  readonly undo?: 'available' | 'undone';
  readonly offersAlwaysAllow?: boolean;
  readonly createdBotId?: string;
  readonly savedPart?: BotProposalSavedPart;
}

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

export type BotProposalCardPreview = {
  readonly buttonLabel: string;
} & ({ readonly markdown: string } | { readonly verbatim: string });

export interface BotProposalCardRow {
  readonly label: string;
  readonly value: string;
  readonly preview?: BotProposalCardPreview;
  readonly command?: true;
}

export interface BotProposalCardAction {
  readonly label: string;
  readonly answer: 'accept' | 'always_allow' | 'decline';
  readonly disabled: boolean;
  readonly busy: boolean;
}

export interface BotProposalCardModel {
  readonly phase: BotProposalCardPhase;
  readonly variant: 'card' | 'note';
  readonly title: string;
  readonly glyph: BotGlyph | null;
  readonly rows: readonly BotProposalCardRow[];
  readonly summary: string | null;
  readonly summaryPreview: BotProposalCardPreview | null;
  readonly notePreview: BotProposalCardPreview | null;
  readonly message: string | null;
  readonly intent: 'neutral' | 'attention' | 'positive';
  readonly actions: readonly BotProposalCardAction[];
  readonly alwaysAllowHint: string | null;
  readonly undo: {
    readonly label: string;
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
  alwaysAllow: 'Always allow',
  alwaysAllowHint:
    'Always allow covers most changes to all your Bots and their routines, not just this one. Turn it off in Settings › Permissions.',
  openSettings: 'Open settings',
  appliedPrefix: 'Applied: ',
  undonePrefix: 'Undone: ',
  undo: 'Undo',
  undoChanged:
    "Changed since, so it wasn't undone. Edit this Bot in its settings.",
  undoGone: 'This change can no longer be undone.',
  undoFailed: "Couldn't finish undoing this. Select Undo again.",
  wakeCheckEffect:
    'Runs before each scheduled run. If it exits non-zero, the run is skipped.',
  wakeCheckRemoved: 'The routine runs on its schedule without a check.',
  wakeCheckHiddenSecret: 'Not shown because it may hold a secret.',
  wakeCheckHiddenChanged: "Not shown because the routine's wake check changed.",
  browserProfileOwn: "This Bot's own profile",
  browserProfileOwnEffect: "All of this Bot's chats share its logins.",
  browserProfilePerTask: 'A separate profile for each task',
  browserProfilePerTaskEffect: 'Each task logs in on its own.',
  browserProfileNamedUnknown: 'A profile that was deleted',
  browserProfileNamedUnchecked: "A profile that couldn't be checked",
  browserProfileEffect: "Every agent in this Bot's chats uses its logins.",
  browserProfileAgentAccess: "Required for every agent in this Bot's chats",
  browserProfileNewAgentAccess: "Turned on for every agent in this Bot's chats",
  browserProfileNewKept: 'Already made and kept; Apply uses it',
  finishInSettings: "Finish it in the Bot's settings.",
  placementChangedMeanwhile:
    'This Bot changed while the changes were being applied. Apply them again.',
} as const;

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
  unknown_browser_profile:
    'This browser profile was deleted, so the Bot can no longer use it. Ask for a new proposal.',
  browser_profile_agent_access_off:
    "Agents can't use this browser profile. Turn on agent access for it in Settings, then select Apply again.",
  browser_profile_not_created:
    "The new browser profile couldn't be made, so nothing changed. Ask for a new proposal.",
};

const BRIEF_MESSAGES = {
  none: 'Bot created.',
  pending: 'Bot created. Sending its first message…',
  sent: "Bot created. It's working on its first message.",
  not_delivered: "Bot created, but its first message wasn't delivered.",
  unknown:
    'Bot created. Check its chat to see whether its first message arrived.',
} as const;

export const BOT_PROPOSAL_CARD_LINE_CHARS = 80;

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

function browserProfileRows(
  change: BotProposalCardBrowserProfile,
): BotProposalCardRow[] {
  const labels = BOT_PROPOSAL_CARD_LABELS;
  switch (change.choice) {
    case 'own':
      return [
        { label: 'Browser profile', value: labels.browserProfileOwn },
        { label: 'What it does', value: labels.browserProfileOwnEffect },
      ];
    case 'per_task':
      return [
        { label: 'Browser profile', value: labels.browserProfilePerTask },
        { label: 'What it does', value: labels.browserProfilePerTaskEffect },
      ];
    case 'named':
      return [
        {
          label: 'Browser profile',
          value:
            change.profileName ??
            (change.profileUnchecked === true
              ? labels.browserProfileNamedUnchecked
              : labels.browserProfileNamedUnknown),
        },
        { label: 'What it does', value: labels.browserProfileEffect },
        { label: 'Agent access', value: labels.browserProfileAgentAccess },
      ];
    case 'new':
      return [
        {
          label: 'New browser profile',
          value: change.profileName ?? 'New profile',
        },
        { label: 'What it does', value: labels.browserProfileEffect },
        { label: 'Agent access', value: labels.browserProfileNewAgentAccess },
        ...(change.newProfileKept === true
          ? [{ label: 'Profile', value: labels.browserProfileNewKept }]
          : []),
      ];
  }
}

function rows(source: BotProposalCardSource): BotProposalCardRow[] {
  if (source.kind === 'browser_profile')
    return source.browserProfile === undefined
      ? []
      : browserProfileRows(source.browserProfile);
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

function changedFields(source: BotProposalCardSource): string {
  const placementFields =
    source.showInSidebar !== undefined || source.pinnedToTop !== undefined;
  const fields = [
    ...(source.kind === 'instructions' ? ['instructions'] : []),
    ...(source.kind === 'browser_profile' ? ['browser profile'] : []),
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

export function joinChangedFields(fields: readonly string[]): string {
  const last = fields.at(-1) ?? 'changes';
  const rest = fields.slice(0, -1);
  return rest.length === 0 ? last : `${rest.join(', ')} and ${last}`;
}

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
  if (Date.parse(source.expiresAt) <= nowMs) return 'expired';
  if (local.error === 'unavailable') return 'unavailable';
  if (source.refusal !== null) return 'refused';
  return 'open';
}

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
        : source.kind === 'browser_profile'
          ? `Browser profile for ${source.botName ?? 'a Bot'}`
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
  const part = source.savedPart;
  const saved =
    part === undefined
      ? null
      : botProposalSavedSentence(part, source.undo === 'undone');
  const afterSaved = (message: string): string =>
    saved === null ? message : `${saved} ${message}`;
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
      const placementRetry = placementOnly && refusal === 'revision_conflict';
      const retry =
        !final && (placementRetry || RETRYABLE_REFUSALS.has(refusal));
      const message =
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
