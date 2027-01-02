import type {
  BotOwnerScope,
  BotRecord,
} from '@canopy/protocol/canopy-core/core/bots/record';
import {
  botPinsInScope,
  isBotScopeSettled,
  keepsUnsurePins,
  resolveBotScope,
} from '@canopy/protocol/bots/bot-scope';
import type { WorkspaceContext } from '@canopy/protocol/workspace-context';

export interface BotPinScopeSource {
  readonly projectOwner: (
    projectId: string,
  ) => Promise<WorkspaceContext | null>;
  readonly memberships?: () => Promise<readonly string[] | null>;
}

export interface BotPinScopeEvidence {
  readonly owners: ReadonlyMap<string, WorkspaceContext | null>;
  readonly memberships: readonly string[] | null;
}

const NO_EVIDENCE: BotPinScopeEvidence = {
  owners: new Map(),
  memberships: null,
};

export async function readBotPinScopeEvidence(
  source: BotPinScopeSource | undefined,
  projectIds: readonly string[],
): Promise<BotPinScopeEvidence> {
  if (source === undefined) return NO_EVIDENCE;
  const owners = new Map<string, WorkspaceContext | null>();
  await Promise.all(
    [...new Set(projectIds)].map(async (projectId) => {
      let owner: WorkspaceContext | null;
      try {
        owner = await source.projectOwner(projectId);
      } catch {
        owner = null;
      }
      owners.set(projectId, owner);
    }),
  );
  let memberships: readonly string[] | null;
  try {
    memberships = (await source.memberships?.()) ?? null;
  } catch {
    memberships = null;
  }
  return { owners, memberships };
}

export function pinsInOwnScope<Pin extends { readonly projectId: string }>(
  bot: {
    readonly kind: BotRecord['kind'];
    readonly ownerScope?: BotOwnerScope | undefined;
  },
  pins: readonly Pin[],
  evidence: BotPinScopeEvidence,
): Pin[] {
  const owner = (projectId: string): WorkspaceContext | null =>
    evidence.owners.get(projectId) ?? null;
  const resolution = resolveBotScope(
    {
      kind: bot.kind,
      ...(bot.ownerScope === undefined ? {} : { ownerScope: bot.ownerScope }),
      pins,
    },
    owner,
    { memberships: evidence.memberships },
  );
  return botPinsInScope(pins, resolution, owner);
}

export function pinsThatCount<Pin extends { readonly projectId: string }>(
  bot: {
    readonly kind: BotRecord['kind'];
    readonly ownerScope?: BotOwnerScope | undefined;
  },
  pins: readonly Pin[],
  evidence: BotPinScopeEvidence,
): { readonly counted: Pin[]; readonly ownerUnread: Pin[] } {
  const inScope = pinsInOwnScope(bot, pins, evidence);
  if (bot.kind === 'default' || !isBotScopeSettled(bot.ownerScope))
    return { counted: inScope, ownerUnread: [] };
  const isUnread = (pin: Pin): boolean =>
    evidence.owners.get(pin.projectId) === null;
  return {
    counted: inScope.filter((pin) => !isUnread(pin)),
    ownerUnread: inScope.filter(isUnread),
  };
}

export function pinsToSave<Pin extends { readonly projectId: string }>(
  bot: {
    readonly kind: BotRecord['kind'];
    readonly ownerScope?: BotOwnerScope | undefined;
  },
  pins: readonly Pin[],
  evidence: BotPinScopeEvidence,
): Pin[] {
  const owner = (projectId: string): WorkspaceContext | null =>
    evidence.owners.get(projectId) ?? null;
  return keepsUnsurePins(bot, pins, owner)
    ? [...pins]
    : pinsInOwnScope(bot, pins, evidence);
}
