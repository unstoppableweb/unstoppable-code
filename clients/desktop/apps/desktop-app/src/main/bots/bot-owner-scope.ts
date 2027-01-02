import {
  BOT_GRANTS,
  type BotOwnerScope,
  type BotRecord,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import {
  botPinsInScope,
  isBotScopeConfirmed,
  isBotScopeSettled,
  resolveBotScope,
  type BotScopeResolution,
} from '@canopy/protocol/bots/bot-scope';
import {
  lowerEffectiveBotMode,
  type EffectiveBotMode,
} from '@canopy/protocol/bots/bot-mode';
import { APP_ADVISOR_BOT_ID, type BotId } from '@canopy/protocol/chat-targets';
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
  readonly projectOwner: (
    projectId: string,
  ) => Promise<WorkspaceContext | null>;
  readonly memberships: () => Promise<readonly string[] | null>;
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

export const botPinScopeSource: Pick<
  BotOwnerScopeDeps,
  'projectOwner' | 'memberships'
> = {
  projectOwner: DEFAULT_DEPS.projectOwner,
  memberships: DEFAULT_DEPS.memberships,
};

async function isAccountConfirmed(): Promise<boolean> {
  if (!organizationProjectsAvailable()) return true;
  const { getWorkspaceContextService } =
    await import('../lib/workspace-context-service');
  const service = getWorkspaceContextService();
  const { messageOwner, identityGeneration } = service.adoptedIdentity();
  return (
    messageOwner !== undefined &&
    identityGeneration === service.identityGeneration()
  );
}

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

interface BotOwnerScopeRead {
  readonly resolution: BotScopeResolution;
  readonly owner: (projectId: string) => WorkspaceContext | null;
  readonly memberships: readonly string[] | null;
}

export async function resolveBotOwnerScope(
  bot: BotRecord,
  deps: BotOwnerScopeDeps = DEFAULT_DEPS,
): Promise<BotScopeResolution> {
  return (await readBotOwnerScope(bot, deps)).resolution;
}

async function readBotOwnerScope(
  bot: BotRecord,
  deps: BotOwnerScopeDeps,
): Promise<BotOwnerScopeRead> {
  const memberships = await deps.memberships();
  const owner =
    bot.kind === 'default' || isBotScopeSettled(bot.ownerScope)
      ? (): null => null
      : await ownersOf(
          bot.pins.map((pin) => pin.projectId),
          deps,
        );
  const resolution = resolveBotScope(bot, owner, { memberships });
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
  return { resolution, owner, memberships };
}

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

export interface BotModeLimitRead {
  readonly known: boolean;
  readonly owner: WorkspaceContext | null;
}

const LIMIT_UNKNOWN: BotModeLimitRead = { known: false, owner: null };
const NO_OWNER_LIMIT: BotModeLimitRead = { known: true, owner: null };

interface BotModeLimitDeps extends BotOwnerScopeDeps {
  readonly accountConfirmed: () => Promise<boolean>;
}

export async function readBotModeLimit(
  botId: BotId,
  deps: BotModeLimitDeps = {
    ...DEFAULT_DEPS,
    accountConfirmed: isAccountConfirmed,
  },
): Promise<BotModeLimitRead> {
  if (!(await deps.accountConfirmed())) return LIMIT_UNKNOWN;
  if (botId === APP_ADVISOR_BOT_ID) return NO_OWNER_LIMIT;
  const bot = await deps.readBot(botId);
  const { resolution, owner, memberships } = await readBotOwnerScope(bot, deps);
  if (!isBotScopeConfirmed(bot, resolution, owner, memberships))
    return LIMIT_UNKNOWN;
  return resolution.status === 'decided' &&
    resolution.scope.kind === 'organization'
    ? { known: true, owner: resolution.scope }
    : NO_OWNER_LIMIT;
}

export async function isBotModeLimitKnown(
  botId: BotId,
  deps?: BotModeLimitDeps,
): Promise<boolean> {
  return (await readBotModeLimit(botId, deps)).known;
}

export async function readBotModeNoLift(
  botId: BotId,
  context: WorkspaceContext,
  options: {
    readonly strictOrgPolicy?: boolean;
    readonly strictPolicy?: boolean;
  } = {},
  deps: Pick<BotOwnerScopeDeps, 'selectedContext'> & {
    readonly readMode?: (
      botId: BotId,
      context: WorkspaceContext,
      isLimitKnown: () => Promise<boolean>,
    ) => Promise<EffectiveBotMode>;
    readonly readLimit?: (botId: BotId) => Promise<BotModeLimitRead>;
  } = DEFAULT_DEPS,
): Promise<EffectiveBotMode> {
  const readMode =
    deps.readMode ??
    (async (
      bot: BotId,
      read: WorkspaceContext,
      isLimitKnown: () => Promise<boolean>,
    ): Promise<EffectiveBotMode> => {
      const modes = await import('./bot-mode');
      return modes.getEffectiveBotMode(
        bot,
        read,
        {
          ...(options.strictPolicy
            ? modes.STRICT_BOT_MODE_READERS
            : modes.DEFAULT_BOT_MODE_READERS),
          isLimitKnown,
        },
        options,
      );
    });
  const readLimit = deps.readLimit ?? readBotModeLimit;
  const limits: BotModeLimitRead[] = [];
  let limit: Promise<BotModeLimitRead> | undefined;
  const isLimitKnown = async (): Promise<boolean> => {
    limit ??= readLimit(botId);
    const read = await limit;
    limits.push(read);
    return read.known;
  };
  const selected = await deps.selectedContext();
  const contexts = [context];
  let lowest = await readMode(botId, context, isLimitKnown);
  const lowerTo = async (other: WorkspaceContext): Promise<void> => {
    if (contexts.some((read) => isSameWorkspaceContext(read, other))) return;
    contexts.push(other);
    lowest = lowerEffectiveBotMode(
      lowest,
      await readMode(botId, other, isLimitKnown),
    );
  };
  await lowerTo(selected);
  const [checked] = limits;
  if (checked === undefined) return lowest;
  if (checked.owner !== null) await lowerTo(checked.owner);
  await lowerTo(await deps.selectedContext());
  return lowest;
}

export async function readBotTurnMode(
  botId: BotId,
  options: { readonly strictOrgPolicy?: boolean } = {},
): Promise<EffectiveBotMode> {
  return readBotModeNoLift(botId, await readBotModeContext(botId), options);
}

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

export async function isOwnerScopeAdmissible(
  scope: BotOwnerScope,
): Promise<boolean> {
  return (
    scope.kind === 'personal' ||
    (await DEFAULT_DEPS.memberships())?.includes(scope.organizationId) === true
  );
}

const stamped = new Map<
  string,
  { readonly ownerScope: BotOwnerScope; readonly pins?: string[] }
>();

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

const moves = new Map<
  string,
  { readonly ownerScope: BotOwnerScope; readonly unpin?: string[] }
>();

export async function scopeBotMove(
  bot: Pick<BotRecord, 'botId' | 'pins'>,
  target: WorkspaceContext,
  retryKey: string | undefined,
  deps: BotOwnerScopeDeps = DEFAULT_DEPS,
): Promise<{ readonly ownerScope: BotOwnerScope; readonly unpin?: string[] }> {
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
