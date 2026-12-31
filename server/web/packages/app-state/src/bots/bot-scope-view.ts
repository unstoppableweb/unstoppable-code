import type { BotsSnapshot } from '@canopy/app-core';
import type { BotPin, BotRecord } from '@canopy/protocol/canopy-core/core';
import {
  botPinsInScope,
  isBotScopeSettled,
  keepsUnsurePins,
  resolveBotScope,
  type BotProjectOwner,
  type BotScopeResolution,
} from '@canopy/protocol/bots/bot-scope';
import {
  isSameWorkspaceContext,
  type WorkspaceContext,
} from '@canopy/protocol/workspace-context';

export interface BotScopeFacts {
  readonly context: WorkspaceContext | undefined;
  readonly projectOwner: BotProjectOwner;
  readonly memberships: readonly string[];
}

export interface BotScopeView {
  readonly resolution: BotScopeResolution;
  readonly scope: WorkspaceContext | null;
  readonly shown: boolean;
  readonly unavailable: boolean;
  readonly pins: readonly BotPin[];
  readonly droppedPins: readonly BotPin[];
}

function lowerCased(context: WorkspaceContext): WorkspaceContext {
  return context.kind === 'personal'
    ? context
    : {
        kind: 'organization',
        organizationId: context.organizationId.toLowerCase(),
      };
}

function normalizedFacts(facts: BotScopeFacts): {
  readonly projectOwner: BotProjectOwner;
  readonly memberships: readonly string[];
} {
  return {
    projectOwner: (projectId) => {
      const owner = facts.projectOwner(projectId);
      return owner === null ? null : lowerCased(owner);
    },
    memberships: facts.memberships.map((id) => id.toLowerCase()),
  };
}

const NO_PINS: readonly BotPin[] = [];

function viewWith(
  bot: BotRecord,
  context: WorkspaceContext | undefined,
  projectOwner: BotProjectOwner,
  memberships: readonly string[],
): BotScopeView {
  const resolution = resolveBotScope(bot, projectOwner, {
    memberships: memberships.length === 0 ? null : memberships,
  });
  if (context === undefined)
    return {
      resolution,
      scope:
        resolution.status === 'decided' ? lowerCased(resolution.scope) : null,
      shown: true,
      unavailable: false,
      pins: bot.pins,
      droppedPins: NO_PINS,
    };
  if (resolution.status !== 'decided')
    return {
      resolution,
      scope: null,
      shown: true,
      unavailable: false,
      pins: bot.pins,
      droppedPins: NO_PINS,
    };
  const scope = lowerCased(resolution.scope);
  const unavailable =
    scope.kind === 'organization' &&
    !memberships.includes(scope.organizationId);
  const kept = keepsUnsurePins(bot, bot.pins, projectOwner)
    ? bot.pins
    : botPinsInScope(bot.pins, { ...resolution, scope }, projectOwner);
  const pins = kept.length === bot.pins.length ? bot.pins : kept;
  const droppedPins =
    pins === bot.pins ? NO_PINS : bot.pins.filter((pin) => !kept.includes(pin));
  const home: WorkspaceContext = unavailable ? { kind: 'personal' } : scope;
  return {
    resolution,
    scope,
    shown: isSameWorkspaceContext(home, context),
    unavailable,
    pins,
    droppedPins,
  };
}

export function viewBotScope(
  bot: BotRecord,
  facts: BotScopeFacts,
): BotScopeView {
  const { projectOwner, memberships } = normalizedFacts(facts);
  return viewWith(bot, facts.context, projectOwner, memberships);
}

export function botPinsWithUnreadOwner(
  bot: Pick<BotRecord, 'kind' | 'ownerScope'>,
  view: Pick<BotScopeView, 'pins'>,
  unreadProjectIds: ReadonlySet<string>,
): readonly BotPin[] {
  return bot.kind !== 'default' && isBotScopeSettled(bot.ownerScope)
    ? view.pins.filter((pin) => unreadProjectIds.has(pin.projectId))
    : NO_PINS;
}

export interface BotsScopeFilter {
  readonly shows: (bot: BotRecord) => boolean;
  readonly unavailable: (bot: BotRecord) => boolean;
}

export interface BotsScope {
  readonly snapshot: BotsSnapshot;
  readonly filter: BotsScopeFilter | undefined;
  readonly viewOf: (bot: BotRecord) => BotScopeView;
}

export function scopeBots(
  snapshot: BotsSnapshot,
  facts: BotScopeFacts,
): BotsScope {
  const { projectOwner, memberships } = normalizedFacts(facts);
  const views = new Map<string, BotScopeView>();
  const viewOf = (bot: BotRecord): BotScopeView => {
    let view = views.get(bot.botId);
    if (view === undefined) {
      view = viewWith(bot, facts.context, projectOwner, memberships);
      views.set(bot.botId, view);
    }
    return view;
  };
  if (snapshot.status !== 'ready')
    return { snapshot, filter: undefined, viewOf };
  let changed = false;
  const bots = snapshot.bots.map((bot) => {
    const { pins } = viewOf(bot);
    if (pins === bot.pins) return bot;
    changed = true;
    return { ...bot, pins: [...pins] };
  });
  return {
    snapshot: changed ? { ...snapshot, bots } : snapshot,
    filter:
      facts.context === undefined
        ? undefined
        : {
            shows: (bot) => viewOf(bot).shown,
            unavailable: (bot) => viewOf(bot).unavailable,
          },
    viewOf,
  };
}

export function botScopePinProjects<Project extends { readonly id: string }>(
  scope: WorkspaceContext | null,
  context: WorkspaceContext | undefined,
  saved: readonly Project[],
  inContext: readonly Project[],
  projectOwner: BotProjectOwner,
): readonly Project[] {
  if (scope === null || context === undefined) return inContext;
  return saved.filter((project) => {
    const owner = projectOwner(project.id);
    return owner !== null && isSameWorkspaceContext(owner, scope);
  });
}

export function needsBotScopeChoice(
  view: Pick<BotScopeView, 'resolution'>,
  facts: Pick<BotScopeFacts, 'context' | 'memberships'>,
): boolean {
  return (
    facts.context !== undefined &&
    facts.memberships.length > 0 &&
    view.resolution.status === 'unconfirmed'
  );
}

export function botPinsOutsideScope(
  bot: Pick<BotRecord, 'pins'>,
  target: WorkspaceContext,
  projectOwner: BotProjectOwner,
): readonly BotPin[] {
  return bot.pins.filter((pin) => {
    const owner = projectOwner(pin.projectId);
    return owner !== null && !isSameWorkspaceContext(owner, target);
  });
}

export interface BotScopeChoice {
  readonly scope: WorkspaceContext;
  readonly label: string;
}

export function suggestBotScope(
  bot: Pick<BotRecord, 'pins'>,
  choices: readonly BotScopeChoice[],
  context: WorkspaceContext | undefined,
  projectOwner: BotProjectOwner,
): { readonly choice: BotScopeChoice; readonly fromPins: boolean } | null {
  const counts = choices.map(
    (choice) =>
      bot.pins.filter((pin) => {
        const owner = projectOwner(pin.projectId);
        return owner !== null && isSameWorkspaceContext(owner, choice.scope);
      }).length,
  );
  const most = Math.max(0, ...counts);
  const selected = choices.find(
    (choice) =>
      context !== undefined && isSameWorkspaceContext(choice.scope, context),
  );
  if (most > 0) {
    const tied = choices.filter((_, index) => counts[index] === most);
    const choice =
      tied.find((candidate) => candidate === selected) ?? tied[0] ?? null;
    return choice === null ? null : { choice, fromPins: true };
  }
  const choice = selected ?? choices[0] ?? null;
  return choice === null ? null : { choice, fromPins: false };
}
