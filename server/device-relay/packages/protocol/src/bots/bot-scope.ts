import type {
  BotOwnerScope,
  BotOwnerScopeBasis,
  BotPin,
  BotRecord,
} from '../canopy-core/core/bots/record';
import type { WorkspaceContext } from '../workspace-context';

export interface BotScopeEvidence {
  readonly orgAudience?: readonly string[];
  readonly orgWork?: readonly string[];
  readonly orgPlugins?: readonly string[];
  readonly memberships: readonly string[] | null;
}

export type BotProjectOwner = (projectId: string) => WorkspaceContext | null;

export type BotScopeResolution =
  | { readonly status: 'default' }
  | { readonly status: 'unconfirmed' }
  | {
      readonly status: 'decided';
      readonly scope: WorkspaceContext;
      readonly basis: BotOwnerScopeBasis | 'personal-pins';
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

export function botOwnerScopeContext(scope: BotOwnerScope): WorkspaceContext {
  return scope.kind === 'personal'
    ? PERSONAL
    : { kind: 'organization', organizationId: scope.organizationId };
}

export function isBotScopeSettled(scope: BotOwnerScope | undefined): boolean {
  return scope !== undefined && scope.basis !== 'single-org';
}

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
  if (pinOrgs.length > 0) return { status: 'unconfirmed' };
  if (stored !== undefined) return stored;
  const [single] = memberships ?? [];
  if (memberships?.length === 1 && single !== undefined)
    return inferred(single, 'single-org');
  return { status: 'unconfirmed' };
}

export function isBotScopeConfirmed(
  bot: {
    readonly ownerScope?: BotOwnerScope | undefined;
    readonly pins: readonly Pick<BotPin, 'projectId'>[];
  },
  resolution: BotScopeResolution,
  projectOwner: BotProjectOwner,
  memberships: readonly string[] | null,
): boolean {
  const inOrganizations = memberships !== null && memberships.length > 0;
  if (resolution.status === 'default') return true;
  if (resolution.status === 'unconfirmed')
    return !inOrganizations || bot.pins.length === 0;
  const { scope } = resolution;
  const otherOrganizations =
    scope.kind === 'personal'
      ? (memberships ?? [])
      : (memberships ?? []).filter((id) => id !== scope.organizationId);
  return (
    (scope.kind === 'personal' ||
      memberships?.includes(scope.organizationId) === true) &&
    (isBotScopeSettled(bot.ownerScope) ||
      otherOrganizations.length === 0 ||
      bot.pins.every((pin) => projectOwner(pin.projectId) !== null))
  );
}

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
