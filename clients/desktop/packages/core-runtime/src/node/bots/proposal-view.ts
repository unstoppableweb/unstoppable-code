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
  projectNames: (proposer: BotProposer) => Promise<ReadonlyMap<string, string>>;
  wakeCheckRoutine?: (
    automationId: string,
  ) => Promise<{ name: string; ifCommand: string | null } | null>;
  browserProfileName?: (profileId: string) => Promise<string | null>;
  undoState?: (proposalId: string) => Promise<'available' | 'undone' | null>;
  offersAlwaysAllow?: (proposalId: string) => Promise<boolean>;
}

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

export const WAKE_CHECK_HIDDEN_DISPLAY = {
  secret: '<wake check hidden: it may hold a secret>',
  invisible: '<wake check hidden: it has hidden characters>',
} as const;

function proposedWakeCheck(command: string | null): string | null {
  if (command === null) return null;
  const screen = screenWakeCheckCommand(command);
  return screen.allowed ? command : WAKE_CHECK_HIDDEN_DISPLAY[screen.reason];
}

const UNNAMED_PROJECT = 'A project';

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
    } catch {}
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
    } catch {}
  }
  let browserProfileName: string | null = null;
  let browserProfileUnchecked = false;
  if (change.kind === 'browser_profile') {
    const choice = change.browserProfile;
    if (choice.kind === 'new') browserProfileName = choice.displayName;
    else if (choice.kind === 'named') {
      if (dependencies.browserProfileName === undefined)
        browserProfileUnchecked = true;
      else
        try {
          browserProfileName = await dependencies.browserProfileName(
            choice.profileId,
          );
        } catch {
          browserProfileUnchecked = true;
        }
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
    } catch {}
  }
  let createdBotId: BotRecord['botId'] | null = null;
  if (
    change.kind === 'create' &&
    record.state === 'accepted' &&
    record.result !== null
  ) {
    const { botId } = record.result;
    try {
      const bots = await dependencies.readVisibleBots();
      if (bots.some((bot) => bot.botId === botId)) createdBotId = botId;
    } catch {}
  }
  let offersAlwaysAllow = false;
  if (record.state === 'open') {
    try {
      offersAlwaysAllow =
        (await dependencies.offersAlwaysAllow?.(record.proposalId)) ?? false;
    } catch {}
  }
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
    ...(change.kind === 'browser_profile'
      ? {
          browserProfile: {
            choice: change.browserProfile.kind,
            profileName: browserProfileName,
            ...(browserProfileUnchecked
              ? { profileUnchecked: true as const }
              : {}),
            ...(record.state === 'open' && record.browserProfileMade === true
              ? { newProfileKept: true as const }
              : {}),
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
