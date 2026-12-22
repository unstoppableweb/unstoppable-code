import type {
  BotOwnerScope,
  BotRecord,
} from '@canopy/protocol/canopy-core/core/bots/record';
import {
  botPinsInScope,
  resolveBotScope,
} from '@canopy/protocol/bots/bot-scope';
import type { WorkspaceContext } from '@canopy/protocol/workspace-context';

/**
 * CAN-10694: where a host reads a pinned project's owner and the person's
 * organizations, for keeping a Bot's pins in its scope (CAN-10680 rule C).
 */
export interface BotPinScopeSource {
  /** A saved project's owner; `null` when it can't be told. */
  readonly projectOwner: (
    projectId: string,
  ) => Promise<WorkspaceContext | null>;
  /** The person's organizations; `null` when unknown. Absent: unknown. */
  readonly memberships?: () => Promise<readonly string[] | null>;
}

/** What `pinsInOwnScope` decides from, read before any lock is taken. */
export interface BotPinScopeEvidence {
  readonly owners: ReadonlyMap<string, WorkspaceContext | null>;
  readonly memberships: readonly string[] | null;
}

/** No source: every owner unknown, so every pin stays. */
const NO_EVIDENCE: BotPinScopeEvidence = {
  owners: new Map(),
  memberships: null,
};

/**
 * The owners of `projectIds` and the person's organizations. A lookup that
 * fails is unknown, never decisive: its pin stays.
 */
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

/**
 * CAN-10694, the one decision every pin write and pin reader uses: of
 * `pins`, the ones in the scope the Bot has with exactly these pins (its
 * stored scope, else what these pins and the memberships infer). A pin
 * whose project's owner is unknown stays, and so does every pin while the
 * scope is undecided or the Bot is the default one.
 */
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
