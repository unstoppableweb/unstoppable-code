import type {
  BotOwnerScope,
  BotOwnerScopeBasis,
  BotPin,
  BotRecord,
} from '../canopy-core/core/bots/record';
import type { WorkspaceContext } from '../workspace-context';

/**
 * Evidence of an organization for a Bot saved before scopes (CAN-10680 rule
 * E2–E4), by organization ID. A rule decides only when it names exactly one
 * organization.
 */
export interface BotScopeEvidence {
  /** Its share or suggestion has that organization's audience. */
  readonly orgAudience?: readonly string[];
  /** Its work entries, chats, routines or triggers ran in that org's projects. */
  readonly orgWork?: readonly string[];
  /** It uses that organization's plugins or connectors. */
  readonly orgPlugins?: readonly string[];
  /** The person's organizations; `null` when not known. */
  readonly memberships: readonly string[] | null;
}

/** The owner of a saved project; `null` when it can't be told. */
export type BotProjectOwner = (projectId: string) => WorkspaceContext | null;

export type BotScopeResolution =
  /** The default Bot belongs to every scope. */
  | { readonly status: 'default' }
  /** Nothing decides yet: shown in every scope until the person chooses. */
  | { readonly status: 'unconfirmed' }
  | {
      readonly status: 'decided';
      readonly scope: WorkspaceContext;
      /** `personal-pins` is read-time only and never stored. */
      readonly basis: BotOwnerScopeBasis | 'personal-pins';
      /** The `ownerScope` to save for this inference; `null`: don't save. */
      readonly save: BotOwnerScope | null;
    };

const PERSONAL: WorkspaceContext = { kind: 'personal' };

function onlyOne(ids: readonly string[] | undefined): string | null {
  const distinct = new Set(ids ?? []);
  if (distinct.size !== 1) return null;
  const [id] = distinct;
  return id ?? null;
}

function sameScope(left: WorkspaceContext, right: WorkspaceContext): boolean {
  return left.kind === 'personal'
    ? right.kind === 'personal'
    : right.kind === 'organization' &&
        left.organizationId === right.organizationId;
}

/** The stored scope as a workspace context, without its basis. */
export function botOwnerScopeContext(scope: BotOwnerScope): WorkspaceContext {
  return scope.kind === 'personal'
    ? PERSONAL
    : { kind: 'organization', organizationId: scope.organizationId };
}

/**
 * Whether a stored scope decides whatever the pins say. One saved as
 * `single-org` doesn't: it is a guess from the person's membership, and
 * v1.36.0 release candidates also saved it for Bots whose pins name several
 * owners. It ranks as that guess does.
 */
export function isBotScopeSettled(scope: BotOwnerScope | undefined): boolean {
  return scope !== undefined && scope.basis !== 'single-org';
}

/**
 * CAN-10681: the ONE place that decides a Bot's scope. In order: the stored
 * `ownerScope`, unless its basis is `single-org`; the organization of its
 * org-owned pins (it wins over Personal pins, rule C); its share or suggestion
 * audience; its work; its plugins; Personal-only pins; a stored `single-org`
 * scope or the person's only organization, only when no pin names an owner;
 * otherwise `unconfirmed`, which is never hidden. An inference is saved only
 * when nothing is stored and it names an organization the person belongs to
 * now (rules E1–E5).
 */
export function resolveBotScope(
  bot: Pick<BotRecord, 'kind' | 'ownerScope'> & {
    readonly pins: readonly Pick<BotPin, 'projectId'>[];
  },
  projectOwner: BotProjectOwner,
  evidence: BotScopeEvidence,
): BotScopeResolution {
  if (bot.kind === 'default') return { status: 'default' };
  const stored: BotScopeResolution | undefined = bot.ownerScope && {
    status: 'decided',
    scope: botOwnerScopeContext(bot.ownerScope),
    basis: bot.ownerScope.basis,
    save: null,
  };
  if (stored !== undefined && isBotScopeSettled(bot.ownerScope)) return stored;
  const pinOrgs: string[] = [];
  let personalPin = false;
  for (const pin of bot.pins) {
    const owner = projectOwner(pin.projectId);
    if (owner?.kind === 'organization') pinOrgs.push(owner.organizationId);
    else if (owner?.kind === 'personal') personalPin = true;
  }
  const memberships = evidence.memberships;
  const inferred = (
    organizationId: string,
    basis: BotOwnerScopeBasis,
  ): BotScopeResolution => ({
    status: 'decided',
    scope: { kind: 'organization', organizationId },
    basis,
    save:
      stored === undefined && memberships?.includes(organizationId) === true
        ? { kind: 'organization', organizationId, basis }
        : null,
  });
  const orgRules: readonly (readonly [
    BotOwnerScopeBasis,
    readonly string[] | undefined,
  ])[] = [
    ['org-pins', pinOrgs],
    ['org-audience', evidence.orgAudience],
    ['org-work', evidence.orgWork],
    ['org-plugins', evidence.orgPlugins],
  ];
  for (const [basis, ids] of orgRules) {
    const organizationId = onlyOne(ids);
    if (organizationId !== null) return inferred(organizationId, basis);
  }
  if (personalPin && pinOrgs.length === 0)
    return {
      status: 'decided',
      scope: PERSONAL,
      basis: 'personal-pins',
      save: null,
    };
  // Pins in several organizations: one membership can't choose between them.
  if (pinOrgs.length > 0) return { status: 'unconfirmed' };
  if (stored !== undefined) return stored;
  const [single] = memberships ?? [];
  if (memberships?.length === 1 && single !== undefined)
    return inferred(single, 'single-org');
  return { status: 'unconfirmed' };
}

/**
 * Whether a save of `pins` must keep them all: no settled scope decides for
 * the Bot, and an owner that can't be told could change what the pins infer.
 * The registry and the view a pin save starts from both ask this.
 */
export function keepsUnsurePins(
  bot: Pick<BotRecord, 'kind'> & {
    readonly ownerScope?: BotOwnerScope | undefined;
  },
  pins: readonly Pick<BotPin, 'projectId'>[],
  projectOwner: BotProjectOwner,
): boolean {
  return (
    bot.kind !== 'default' &&
    !isBotScopeSettled(bot.ownerScope) &&
    pins.some((pin) => projectOwner(pin.projectId) === null)
  );
}

/**
 * Rule C at read time: the pins a Bot keeps in its scope. A pin whose
 * project's owner can't be told stays; with no decided scope every pin stays.
 */
export function botPinsInScope<Pin extends Pick<BotPin, 'projectId'>>(
  pins: readonly Pin[],
  resolution: BotScopeResolution,
  projectOwner: BotProjectOwner,
): Pin[] {
  if (resolution.status !== 'decided') return [...pins];
  return pins.filter((pin) => {
    const owner = projectOwner(pin.projectId);
    return owner === null || sameScope(owner, resolution.scope);
  });
}
