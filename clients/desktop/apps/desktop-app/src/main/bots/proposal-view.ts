import type { BotRecord } from '@canopy/protocol/canopy-core';
import type { BotProposalView } from '@canopy/desktop-shared/lib/bot-proposals';
import type { BotProposalRecord, BotProposer } from './proposal-store';
import { botMayHoldStandingChoice } from './proposals';

export interface BotProposalViewDependencies {
  readVisibleBots: () => Promise<BotRecord[]>;
  /** Display names of projects the proposer may see, by project ID. */
  projectNames: (proposer: BotProposer) => Promise<ReadonlyMap<string, string>>;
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
  const fields =
    change.kind === 'create'
      ? change.draft
      : change.kind === 'update'
        ? change.patch
        : {};
  // A refusal stays shown until the next answer; an archived chat is final.
  const refusal =
    record.lastRefusal &&
    (record.state === 'open' || record.lastRefusal.reason === 'chat_archived')
      ? record.lastRefusal.reason
      : null;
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
    ...(change.kind === 'instructions'
      ? { instructionsEdit: change.edit }
      : {}),
    expiresAt: record.expiresAt,
    acceptInterrupted:
      record.state === 'open' && record.acceptStartedAt !== null,
    refusal,
    ...(record.state === 'accepted' && record.acceptedBy === 'standing_choice'
      ? { appliedWithoutAsking: true }
      : {}),
    ...(change.kind !== 'create' && !botMayHoldStandingChoice(change.botId)
      ? { noStandingChoice: true }
      : {}),
  };
}
