import type { BotsSnapshot } from '@canopy/app-core';
import type { BotPin, BotRecord } from '@canopy/protocol/canopy-core/core';
import {
  botPinsInScope,
  keepsUnsurePins,
  resolveBotScope,
  type BotProjectOwner,
  type BotScopeResolution,
} from '@canopy/protocol/bots/bot-scope';
import {
  isSameWorkspaceContext,
  type WorkspaceContext,
} from '@canopy/protocol/workspace-context';

/**
 * CAN-10683: what the Bots surfaces read to place a Bot (CAN-10680 rules B,
 * C, D and F). `context` is the selected Personal/organization context;
 * `undefined` (scoping off or not read yet) shows every Bot with all its
 * pins, as before scopes.
 */
export interface BotScopeFacts {
  readonly context: WorkspaceContext | undefined;
  /** A saved project's owner; `null` when it can't be told here. */
  readonly projectOwner: BotProjectOwner;
  /** The person's organization IDs; empty when they belong to none. */
  readonly memberships: readonly string[];
}

export interface BotScopeView {
  readonly resolution: BotScopeResolution;
  /** The decided scope; `null` for the default and an unconfirmed Bot. */
  readonly scope: WorkspaceContext | null;
  /** Listed in the selected context. */
  readonly shown: boolean;
  /**
   * Its organization is one the person no longer belongs to: listed under
   * Personal, marked Unavailable, so it can still be found and deleted.
   */
  readonly unavailable: boolean;
  /**
   * Its pins in its scope. A pin whose owner can't be told stays, and so does
   * every pin while that owner could change an inferred scope.
   */
  readonly pins: readonly BotPin[];
  /**
   * Its pins outside its scope. A pin save from this view leaves them out,
   * and main keeps every stored pin it is sent, so the save drops exactly
   * these; with scoping off or not read yet it drops none.
   */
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

/**
 * Organization IDs compared in lower case: main stores `ownerScope` that
 * way, and S1's resolver compares exactly.
 */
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
  // As main reads them: an empty list is unknown, never a decision.
  const resolution = resolveBotScope(bot, projectOwner, {
    memberships: memberships.length === 0 ? null : memberships,
  });
  // Scoping off or not read yet: every Bot, every pin, as before scopes.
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
  // S1 compares exactly: the lower-cased scope against lower-cased owners.
  // A project whose settings can't be read isn't in the list, so its owner is
  // unknown here. Keep every pin then, as the registry does at a save: one
  // left out of what this view sends is gone.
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

/**
 * The ONE read of where a Bot is listed and which of its pins count: the
 * default and an unconfirmed Bot everywhere, any other Bot only in its own
 * scope, and a Bot of an organization the person left under Personal.
 * Visibility only: the Bot keeps running whatever the sidebar shows.
 */
export function viewBotScope(
  bot: BotRecord,
  facts: BotScopeFacts,
): BotScopeView {
  const { projectOwner, memberships } = normalizedFacts(facts);
  return viewWith(bot, facts.context, projectOwner, memberships);
}

/** What the Bots lists ask of a Bot's scope (`viewBotScope`). */
export interface BotsScopeFilter {
  /** Listed in the selected context. */
  readonly shows: (bot: BotRecord) => boolean;
  /** Its organization is one the person left. */
  readonly unavailable: (bot: BotRecord) => boolean;
}

export interface BotsScope {
  /** The registry with each Bot's pins read in its own scope. */
  readonly snapshot: BotsSnapshot;
  /** `undefined` while scoping is off: every Bot is listed. */
  readonly filter: BotsScopeFilter | undefined;
  /** A Bot's view, by its record in the raw registry read. */
  readonly viewOf: (bot: BotRecord) => BotScopeView;
}

/**
 * Every Bot's view over one registry read, and the read with pins in
 * scope. Views are by Bot ID, so a scoped record finds its view too.
 */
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

/**
 * Rule D: the projects a Bot's pin pickers offer. A decided scope offers
 * the projects that scope owns (a Personal checkout linked to an
 * organization is not the organization's: main would drop that pin). The
 * default Bot, an unconfirmed Bot, or scoping off offers `inContext`, the
 * selected context's projects, as before.
 */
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

/**
 * CAN-10684 rule J: whether a click on `bot` first asks where it belongs:
 * scoping is on and read, the person belongs to an organization, and
 * nothing decides the Bot's scope. Never the default Bot, and never for a
 * person with no organization (their Bot is Personal).
 */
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

/**
 * CAN-10684 rules H and J: `bot`'s pins a move to `target` unpins, those
 * whose project's owner is known and outside `target` (main's
 * `scopeBotMove` drops the same ones).
 */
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

/** A scope the person can put a Bot in, with how the switcher names it. */
export interface BotScopeChoice {
  readonly scope: WorkspaceContext;
  readonly label: string;
}

/**
 * CAN-10684 rule J: the choice "Where does <Bot> belong?" preselects. A
 * suggestion only, nothing is saved until the person confirms: the choice
 * owning most of the Bot's pins with a known owner (a tie goes to the
 * selected context, then to the list's order), else the selected context,
 * else the first choice. `fromPins` says the pins suggested it.
 */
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
