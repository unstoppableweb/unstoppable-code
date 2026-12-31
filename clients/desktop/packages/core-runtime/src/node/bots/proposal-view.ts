import {
  escapeInvisibleCharacters,
  screenWakeCheckCommand,
} from '@canopy/protocol/bot-wake-check';
import {
  botProposalSavedPart,
  type BotProposalView,
  type BotRecord,
} from '@canopy/protocol/canopy-core';
import { botProposalOffersUndo } from './change-undo';
import type { BotProposalRecord, BotProposer } from './proposal-store';
import { wakeCheckCommandSha256 } from './wake-check';

export interface BotProposalViewDependencies {
  readVisibleBots: () => Promise<BotRecord[]>;
  /** Display names of projects the proposer may see, by project ID. */
  projectNames: (proposer: BotProposer) => Promise<ReadonlyMap<string, string>>;
  /**
   * A routine's name and check now, for a wake check card (CAN-9816);
   * null when it is gone.
   */
  wakeCheckRoutine?: (
    automationId: string,
  ) => Promise<{ name: string; ifCommand: string | null } | null>;
  /** CAN-9953: whether what a proposal saved can be, or was, undone. */
  undoState?: (proposalId: string) => Promise<'available' | 'undone' | null>;
  /** CAN-9953: whether an open card offers Always allow. */
  offersAlwaysAllow?: (proposalId: string) => Promise<boolean>;
}

/**
 * The check a wake check proposal replaces, as its card shows it (rule S,
 * CAN-9816). The proposal keeps only its digest, so the text is the
 * routine's check now: shown only while it is the one the proposal read and
 * passes the secret screen; otherwise the card says it is not shown. Rule D:
 * the person's own check with invisible characters is shown escaped. Rule
 * V: "changed" means someone else changed the check, so it is computed
 * only for an open proposal whose own change has not landed. A closed card,
 * or an open one whose interrupted Apply already wrote the proposed check
 * (the same test as `wakeCheckWriteOutcome`'s already applied), shows no
 * replaced check.
 */
function previousWakeCheck(
  state: BotProposalRecord['state'],
  baseSha256: string | null,
  proposed: string | null,
  current: string | null,
): Pick<
  NonNullable<BotProposalView['wakeCheck']>,
  'previousCommand' | 'previousCommandHidden'
> {
  if (state !== 'open' || baseSha256 === null || current === proposed)
    return { previousCommand: null, previousCommandHidden: null };
  if (current === null || wakeCheckCommandSha256(current) !== baseSha256)
    return { previousCommand: null, previousCommandHidden: 'changed' };
  const screen = screenWakeCheckCommand(current);
  if (screen.allowed)
    return { previousCommand: current, previousCommandHidden: null };
  if (screen.reason === 'secret')
    return { previousCommand: null, previousCommandHidden: 'secret' };
  return {
    previousCommand: escapeInvisibleCharacters(current),
    previousCommandHidden: null,
  };
}

/**
 * Rule E: what the card shows in place of a proposed check the screen
 * refuses now (a record an older build saved). Fixed text, so no part of
 * the command is shown.
 */
export const WAKE_CHECK_HIDDEN_DISPLAY = {
  secret: '<wake check hidden: it may hold a secret>',
  invisible: '<wake check hidden: it has hidden characters>',
} as const;

/** The proposed check as the card shows it: only when the screen allows it. */
function proposedWakeCheck(command: string | null): string | null {
  if (command === null) return null;
  const screen = screenWakeCheckCommand(command);
  return screen.allowed ? command : WAKE_CHECK_HIDDEN_DISPLAY[screen.reason];
}

/** Shown for a pinned project whose name can't be read now. */
const UNNAMED_PROJECT = 'A project';

/**
 * The card's view of one proposal record (CAN-8133). State comes from the
 * record alone, so a reopened chat shows what actually happened.
 */
export async function buildBotProposalView(
  record: BotProposalRecord,
  dependencies: BotProposalViewDependencies,
): Promise<BotProposalView> {
  const change = record.change;
  let names: ReadonlyMap<string, string> = new Map();
  const pins =
    change.kind === 'create'
      ? (change.draft.pins ?? [])
      : change.kind === 'update'
        ? [
            ...(change.patch.pins?.add ?? []),
            ...(change.patch.pins?.remove ?? []),
          ]
        : [];
  if (pins.length > 0) {
    try {
      names = await dependencies.projectNames(record.proposer);
    } catch {
      // Names are display only; the card still shows how many projects.
    }
  }
  const label = (projectId: string): string =>
    names.get(projectId) ?? UNNAMED_PROJECT;
  let botName: string | null = null;
  if (change.kind !== 'create') {
    try {
      botName =
        (await dependencies.readVisibleBots()).find(
          (bot) => bot.botId === change.botId,
        )?.name ?? null;
    } catch {
      botName = null;
    }
  }
  let routine: { name: string; ifCommand: string | null } | null = null;
  if (
    change.kind === 'wake_check' &&
    dependencies.wakeCheckRoutine !== undefined
  ) {
    try {
      routine = await dependencies.wakeCheckRoutine(change.automationId);
    } catch {
      // Display only; the card names "a routine" and shows no old check.
    }
  }
  const fields =
    change.kind === 'create'
      ? change.draft
      : change.kind === 'update'
        ? change.patch
        : {};
  let undo: 'available' | 'undone' | null = null;
  if (botProposalOffersUndo(record)) {
    try {
      undo = (await dependencies.undoState?.(record.proposalId)) ?? null;
    } catch {
      // The line still says what changed, without Undo.
    }
  }
  let createdBotId: BotRecord['botId'] | null = null;
  // Any accepted create: without a card, on Apply, or set up (CAN-10626).
  if (
    change.kind === 'create' &&
    record.state === 'accepted' &&
    record.result !== null
  ) {
    const { botId } = record.result;
    try {
      // A Bot deleted since has no settings to open.
      const bots = await dependencies.readVisibleBots();
      if (bots.some((bot) => bot.botId === botId)) createdBotId = botId;
    } catch {
      // The line still names the Bot, without Open settings.
    }
  }
  let offersAlwaysAllow = false;
  if (record.state === 'open') {
    try {
      offersAlwaysAllow =
        (await dependencies.offersAlwaysAllow?.(record.proposalId)) ?? false;
    } catch {
      // The card still takes an answer, without Always allow.
    }
  }
  // A refusal stays shown until the next answer; an archived chat is final.
  const refusal =
    record.lastRefusal &&
    (record.state === 'open' || record.lastRefusal.reason === 'chat_archived')
      ? record.lastRefusal.reason
      : null;
  const savedPart = botProposalSavedPart(record);
  return {
    proposalId: record.proposalId,
    kind: change.kind,
    state: record.state,
    botName,
    ...(fields.name !== undefined ? { name: fields.name } : {}),
    ...(fields.description !== undefined
      ? { description: fields.description }
      : {}),
    ...(fields.glyph !== undefined ? { glyph: fields.glyph } : {}),
    pinsAdded: (change.kind === 'create'
      ? (change.draft.pins ?? [])
      : change.kind === 'update'
        ? (change.patch.pins?.add ?? [])
        : []
    ).map(label),
    ...(change.kind === 'create'
      ? { pinIds: [...(change.draft.pins ?? [])] }
      : {}),
    pinsRemoved: (change.kind === 'update'
      ? (change.patch.pins?.remove ?? [])
      : []
    ).map(label),
    ...(fields.showInSidebar !== undefined
      ? { showInSidebar: fields.showInSidebar }
      : {}),
    ...(fields.pinnedToTop !== undefined
      ? { pinnedToTop: fields.pinnedToTop }
      : {}),
    ...(change.kind === 'create' && change.draft.instructions !== undefined
      ? { instructions: change.draft.instructions }
      : {}),
    ...(change.kind === 'create' && change.draft.brief !== undefined
      ? { brief: change.draft.brief }
      : {}),
    ...(record.state === 'accepted' &&
    record.brief !== undefined &&
    record.brief !== null
      ? { briefState: record.brief.state }
      : {}),
    ...(change.kind === 'instructions'
      ? { instructionsEdit: change.edit }
      : {}),
    ...(change.kind === 'wake_check'
      ? {
          wakeCheck: {
            routineName: routine?.name ?? null,
            // Screened at propose and accept; a record that fails the
            // screen now (an older build's) shows only its display.
            command: proposedWakeCheck(change.ifCommand),
            replacesCheck: change.base.ifCommandSha256 !== null,
            ...previousWakeCheck(
              record.state,
              change.base.ifCommandSha256,
              change.ifCommand,
              routine?.ifCommand ?? null,
            ),
          },
        }
      : {}),
    expiresAt: record.expiresAt,
    acceptInterrupted:
      record.state === 'open' && record.acceptStartedAt !== null,
    refusal,
    ...(record.state === 'accepted' && record.acceptedBy === 'standing_choice'
      ? { appliedWithoutAsking: true }
      : {}),
    ...(createdBotId !== null ? { createdBotId } : {}),
    ...(undo !== null ? { undo } : {}),
    ...(savedPart !== null ? { savedPart } : {}),
    ...(offersAlwaysAllow ? { offersAlwaysAllow: true } : {}),
  };
}
