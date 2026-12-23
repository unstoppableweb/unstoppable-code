/**
 * CAN-10681: Electron main's side of a custom Bot's owner scope (CAN-10680
 * rules A, C, E and G). `resolveBotScope` (protocol) decides; this file only
 * gathers its evidence, saves a decisive inference once, and answers the
 * context a Bot's own turns read their mode in.
 */
import {
  BOT_GRANTS,
  type BotOwnerScope,
  type BotRecord,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import {
  botPinsInScope,
  isBotScopeSettled,
  resolveBotScope,
  type BotScopeResolution,
} from '@canopy/protocol/bots/bot-scope';
import {
  isBotModeAbove,
  type BotMode,
  type EffectiveBotMode,
} from '@canopy/protocol/bots/bot-mode';
import type { BotId } from '@canopy/protocol/chat-targets';
import {
  PERSONAL_WORKSPACE_CONTEXT,
  isSameWorkspaceContext,
  serializeWorkspaceContext,
  type WorkspaceContext,
} from '@canopy/protocol/workspace-context';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../canopy-runtime/desktop-runtime-identity';
import { organizationProjectsAvailable } from '../local-only/hosted-features';
import { logMainProcessWarn } from '../lib/main-process-logging';

export interface BotOwnerScopeDeps {
  readonly readBot: (botId: string) => Promise<BotRecord>;
  /** A saved project's owner; `null` when it can't be told. */
  readonly projectOwner: (
    projectId: string,
  ) => Promise<WorkspaceContext | null>;
  /** The person's organizations now; `null` when unknown or none. */
  readonly memberships: () => Promise<readonly string[] | null>;
  /** The selected context; Personal without organization projects. */
  readonly selectedContext: () => Promise<WorkspaceContext>;
  readonly persist: (bot: BotRecord, scope: BotOwnerScope) => Promise<void>;
}

const OWNER_SCOPE_CALLER: CanopyCallerDescriptor = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'electron-main-bot-owner-scope',
  authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
  interfaceKind: 'desktop',
  grants: [BOT_GRANTS.read, BOT_GRANTS.write],
};

const DEFAULT_DEPS: BotOwnerScopeDeps = {
  readBot: async (botId) =>
    (await import('./bot-services-runtime')).readVisibleBot(botId),
  projectOwner: async (projectId) => {
    const owner = await (
      await import('../lib/project-owner')
    ).resolveProjectSavedOwner({ projectId });
    if (owner.kind === 'personal') return PERSONAL_WORKSPACE_CONTEXT;
    return owner.kind === 'organization'
      ? {
          kind: 'organization',
          organizationId: owner.organizationId.toLowerCase(),
        }
      : null;
  },
  memberships: async () => {
    if (!organizationProjectsAvailable()) return null;
    const { getWorkspaceContextService } =
      await import('../lib/workspace-context-service');
    const organizations = getWorkspaceContextService().getState().organizations;
    return organizations.length === 0
      ? null
      : organizations.map((organization) => organization.id.toLowerCase());
  },
  selectedContext: async () => {
    const { getWorkspaceScopingContext } =
      await import('../lib/workspace-context-service');
    return getWorkspaceScopingContext() ?? PERSONAL_WORKSPACE_CONTEXT;
  },
  persist: async (bot, scope) => {
    const { getDesktopCanopyRuntime } =
      await import('../canopy-runtime/desktop-runtime-access');
    const metadata = {
      idempotencyKey: `bots.owner-scope:${bot.botId}:${bot.revision}`,
    };
    await getDesktopCanopyRuntime().instruction(
      'core.bots.update',
      {
        botId: bot.botId,
        expectedRevision: bot.revision,
        patch: { ownerScope: scope },
        _meta: metadata,
      },
      { caller: OWNER_SCOPE_CALLER, metadata },
    );
  },
};

/**
 * CAN-10694: the registry's pin scope source in main (store writes and
 * scoped pin reads), the same owners and memberships this file reads.
 */
export const botPinScopeSource: Pick<
  BotOwnerScopeDeps,
  'projectOwner' | 'memberships'
> = {
  projectOwner: DEFAULT_DEPS.projectOwner,
  memberships: DEFAULT_DEPS.memberships,
};

/** Saves already tried this process, by Bot, revision and memberships. */
const attempted = new Set<string>();
const ATTEMPTED_LIMIT = 512;

async function ownersOf(
  projectIds: readonly string[],
  deps: BotOwnerScopeDeps,
): Promise<(projectId: string) => WorkspaceContext | null> {
  const owners = new Map<string, WorkspaceContext | null>();
  await Promise.all(
    projectIds.map(async (projectId) => {
      owners.set(
        projectId,
        await deps.projectOwner(projectId).catch(() => null),
      );
    }),
  );
  return (projectId) => owners.get(projectId) ?? null;
}

/**
 * The Bot's scope now. A decisive inference is saved once per (Bot, revision,
 * memberships), never awaited: a failed or conflicting save is only logged
 * and the next read infers again from the same evidence. Nothing is saved
 * while a pinned project's owner is unknown.
 */
export async function resolveBotOwnerScope(
  bot: BotRecord,
  deps: BotOwnerScopeDeps = DEFAULT_DEPS,
): Promise<BotScopeResolution> {
  const memberships = await deps.memberships();
  // A settled scope decides alone: no project reads on the hot path.
  const owner =
    bot.kind === 'default' || isBotScopeSettled(bot.ownerScope)
      ? (): null => null
      : await ownersOf(
          bot.pins.map((pin) => pin.projectId),
          deps,
        );
  // CAN-10687 wires the audience, work and plugin evidence.
  const resolution = resolveBotScope(bot, owner, { memberships });
  // An owner unknown now can change the answer, and a stored scope is final:
  // later pin saves drop what is outside it. This read may still use it.
  const complete = bot.pins.every((pin) => owner(pin.projectId) !== null);
  const save =
    resolution.status === 'decided' && complete ? resolution.save : null;
  if (save !== null) {
    const key = `${bot.botId}:${bot.revision}:${(memberships ?? []).join(',')}`;
    if (!attempted.has(key)) {
      if (attempted.size >= ATTEMPTED_LIMIT) attempted.clear();
      attempted.add(key);
      void deps.persist(bot, save).catch((error: unknown) => {
        logMainProcessWarn('[bots] owner scope not saved', error);
      });
    }
  }
  return resolution;
}

/**
 * Rule G, the ONE place: the context a Bot's own turn reads its mode, Always
 * allow and approval key in. The Bot's scope once decided, when Personal or
 * an organization the person belongs to now; otherwise, and with no acting
 * Bot, the selected context as before.
 */
export async function readBotModeContext(
  botId: BotId | null,
  deps: BotOwnerScopeDeps = DEFAULT_DEPS,
): Promise<WorkspaceContext> {
  const selected = await deps.selectedContext();
  if (botId === null) return selected;
  try {
    const resolution = await resolveBotOwnerScope(
      await deps.readBot(botId),
      deps,
    );
    if (resolution.status !== 'decided') return selected;
    const { scope } = resolution;
    return scope.kind === 'personal' ||
      (await deps.memberships())?.includes(scope.organizationId) === true
      ? scope
      : selected;
  } catch {
    return selected;
  }
}

/**
 * `botId`'s mode in `context`, never above its mode in the context selected
 * now: reading a Bot in its own scope never lifts the cap of an organization
 * the window is on (no cap lift is a security rule).
 */
export async function readBotModeNoLift(
  botId: BotId,
  context: WorkspaceContext,
  options: { readonly strictOrgPolicy?: boolean } = {},
  deps: Pick<BotOwnerScopeDeps, 'selectedContext'> & {
    readonly readMode?: (
      botId: BotId,
      context: WorkspaceContext,
    ) => Promise<EffectiveBotMode>;
  } = DEFAULT_DEPS,
): Promise<EffectiveBotMode> {
  const readMode =
    deps.readMode ??
    (async (bot: BotId, read: WorkspaceContext): Promise<EffectiveBotMode> =>
      (await import('./bot-mode')).getEffectiveBotMode(
        bot,
        read,
        undefined,
        options,
      ));
  const selected = await deps.selectedContext();
  const own = await readMode(botId, context);
  if (isSameWorkspaceContext(selected, context)) return own;
  const inSelected = await readMode(botId, selected);
  // The lower mode, carrying either read's organization hold, so an Always
  // allow lifts nothing the selected organization caps (R9).
  const lower = isBotModeAbove(inSelected.mode, own.mode) ? own : inSelected;
  const orgMaxModes = [own.orgMaxMode, inSelected.orgMaxMode].filter(
    (mode) => mode !== null,
  );
  return {
    ...lower,
    cappedByOrg: own.cappedByOrg || inSelected.cappedByOrg,
    orgMaxMode: orgMaxModes.reduce<BotMode | null>(
      (lowest, mode) =>
        lowest === null || isBotModeAbove(lowest, mode) ? mode : lowest,
      null,
    ),
  };
}

/** The mode `botId`'s own turn runs in now (identity block, typed steer). */
export async function readBotTurnMode(
  botId: BotId,
  options: { readonly strictOrgPolicy?: boolean } = {},
): Promise<EffectiveBotMode> {
  return readBotModeNoLift(botId, await readBotModeContext(botId), options);
}

/**
 * Rule C/D on save: of `projectIds`, a pin the Bot already has stays and a
 * new pin is kept only in the scope the Bot has with those pins (so an
 * organization pin still decides a Bot saved before scopes). The registry
 * then keeps only the pins in the Bot's scope (CAN-10694), so a stored pin
 * outside it, which no reader counts, goes with this save.
 */
export async function keepPinsInBotScope(
  bot: Pick<BotRecord, 'kind' | 'ownerScope'> & {
    readonly pins?: readonly { readonly projectId: string }[];
  },
  projectIds: readonly string[],
  deps: BotOwnerScopeDeps = DEFAULT_DEPS,
): Promise<string[]> {
  const stored = new Set((bot.pins ?? []).map((pin) => pin.projectId));
  const pins = projectIds.map((projectId) => ({ projectId }));
  const owner = await ownersOf(projectIds, deps);
  const resolution = resolveBotScope({ ...bot, pins }, owner, {
    memberships: await deps.memberships(),
  });
  const inScope = new Set(
    botPinsInScope(pins, resolution, owner).map((pin) => pin.projectId),
  );
  return projectIds.filter((id) => stored.has(id) || inScope.has(id));
}

/** Whether `scope` may be saved: Personal, or an organization the person is in now. */
export async function isOwnerScopeAdmissible(
  scope: BotOwnerScope,
  deps: BotOwnerScopeDeps = DEFAULT_DEPS,
): Promise<boolean> {
  return (
    scope.kind === 'personal' ||
    (await deps.memberships())?.includes(scope.organizationId) === true
  );
}

/** Stamps by principal and idempotency key, so a keyed retry replays the same params. */
const stamped = new Map<
  string,
  { readonly ownerScope: BotOwnerScope; readonly pins?: string[] }
>();

/**
 * Rule A: a new Bot's scope, the context selected when it is created, and
 * its pins in that scope (rule D), remembered per `retryKey`.
 */
export async function scopeNewBot(
  pins: readonly string[] | undefined,
  retryKey: string | undefined,
  deps: BotOwnerScopeDeps = DEFAULT_DEPS,
): Promise<{ readonly ownerScope: BotOwnerScope; readonly pins?: string[] }> {
  const remembered = retryKey === undefined ? undefined : stamped.get(retryKey);
  if (remembered !== undefined) return remembered;
  const selected = await deps.selectedContext();
  const ownerScope: BotOwnerScope =
    selected.kind === 'personal'
      ? { kind: 'personal', basis: 'created' }
      : {
          kind: 'organization',
          organizationId: selected.organizationId.toLowerCase(),
          basis: 'created',
        };
  const scoped =
    pins === undefined
      ? { ownerScope }
      : {
          ownerScope,
          pins: await keepPinsInBotScope(
            { kind: 'custom', ownerScope },
            pins,
            deps,
          ),
        };
  if (retryKey !== undefined) {
    if (stamped.size >= ATTEMPTED_LIMIT) stamped.clear();
    stamped.set(retryKey, scoped);
  }
  return scoped;
}

/** A move's write, by principal and idempotency key (rule H/J retries). */
const moves = new Map<
  string,
  { readonly ownerScope: BotOwnerScope; readonly unpin?: string[] }
>();

/**
 * CAN-10684 rules H and J: the ONE patch for the person's move (Move to…,
 * or confirming where a Bot belongs): `ownerScope` at `target`, basis
 * `moved`, and `unpin`, the Bot's pins whose project's owner is known and
 * outside `target` (a pin whose owner can't be told stays). Organization
 * IDs are lower-cased here, once. Remembered per `retryKey`, so a retry
 * after a lost reply sends the same params and replays the landed write.
 */
export async function scopeBotMove(
  bot: Pick<BotRecord, 'botId' | 'pins'>,
  target: WorkspaceContext,
  retryKey: string | undefined,
  deps: BotOwnerScopeDeps = DEFAULT_DEPS,
): Promise<{ readonly ownerScope: BotOwnerScope; readonly unpin?: string[] }> {
  // The same key for another Bot or scope is a new request, never a replay.
  const memoKey =
    retryKey === undefined
      ? undefined
      : `${retryKey}\0${bot.botId}\0${serializeWorkspaceContext(target).toLowerCase()}`;
  const remembered = memoKey === undefined ? undefined : moves.get(memoKey);
  if (remembered !== undefined) return remembered;
  const ownerScope: BotOwnerScope =
    target.kind === 'personal'
      ? { kind: 'personal', basis: 'moved' }
      : {
          kind: 'organization',
          organizationId: target.organizationId.toLowerCase(),
          basis: 'moved',
        };
  const projectIds = bot.pins.map((pin) => pin.projectId);
  const owner = await ownersOf(projectIds, deps);
  const unpin = projectIds.filter((projectId) => {
    const pinOwner = owner(projectId);
    return pinOwner !== null && !isSameWorkspaceContext(pinOwner, target);
  });
  const move = unpin.length === 0 ? { ownerScope } : { ownerScope, unpin };
  if (memoKey !== undefined) {
    if (moves.size >= ATTEMPTED_LIMIT) moves.clear();
    moves.set(memoKey, move);
  }
  return move;
}
