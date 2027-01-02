import { marketplacePublicLinkPinnedAt } from '@canopy/protocol/marketplace';
import type { ShareScope } from '@canopy/protocol/sharing';
import type { ShareTarget } from '@canopy/ui-shared/components';
import type { ShareDialogLink } from './ShareDialogFrame';
import type {
  ShareResourceExistingShare,
  ShareResourceShareInput,
} from './ShareResourceDialog';

export interface ExistingShareOwner {
  readonly type: 'system' | 'user' | 'team' | 'organization';
  readonly id?: string;
  readonly name?: string | null;
  readonly organization?: {
    readonly id: string;
    readonly name?: string | null;
  } | null;
}

export interface ExistingShareFacts {
  readonly shareScope?: ShareScope | null;
  readonly owner?: ExistingShareOwner | null;
  readonly publicShare?: {
    readonly upToDate?: boolean;
    readonly updatedAt?: string;
  } | null;
  readonly link?: ShareDialogLink | null;
  readonly updatedAt?: string;
  readonly unpublishedChanges?: boolean;
}

export const SHARED_TEAM_FALLBACK_NAME = 'Shared team';
export const SHARED_ORGANIZATION_FALLBACK_NAME = 'Shared organization';
const TEAM_FALLBACK_NAME = SHARED_TEAM_FALLBACK_NAME;
const ORGANIZATION_FALLBACK_NAME = SHARED_ORGANIZATION_FALLBACK_NAME;

function ownerAudience(
  owner: ExistingShareOwner | null | undefined,
): 'team' | 'organization' | null {
  if (!owner || owner.id === undefined) return null;
  return owner.type === 'team' || owner.type === 'organization'
    ? owner.type
    : null;
}

function ownerTarget(
  owner: ExistingShareOwner | null | undefined,
  personalOrganizationId: string | null,
): ShareTarget | undefined {
  const audience = ownerAudience(owner);
  if (audience === null || !owner || owner.id === undefined) return undefined;
  if (audience === 'organization') {
    return {
      id: owner.id,
      name:
        owner.id === personalOrganizationId
          ? 'Personal'
          : (owner.name ?? ORGANIZATION_FALLBACK_NAME),
    };
  }
  const organization = owner.organization;
  return {
    id: owner.id,
    name: owner.name ?? TEAM_FALLBACK_NAME,
    ...(organization
      ? {
          organizationId: organization.id,
          ...(organization.name ? { secondaryLabel: organization.name } : {}),
        }
      : {}),
  };
}

export function deriveExistingShare(
  facts: ExistingShareFacts,
  personalOrganizationId: string | null = null,
): ShareResourceExistingShare | undefined {
  const scope = facts.shareScope ?? 'private';
  const hasPublicLink =
    facts.publicShare !== null && facts.publicShare !== undefined;
  if (scope === 'private' && !hasPublicLink) return undefined;
  const target = ownerTarget(facts.owner, personalOrganizationId);
  const targetAudience = ownerAudience(facts.owner);
  const link =
    facts.link && (facts.link.kind !== 'public' || hasPublicLink)
      ? facts.link
      : undefined;
  return {
    audience: hasPublicLink ? 'public' : scope,
    ...(target && targetAudience ? { target, targetAudience } : {}),
    ...(facts.publicShare?.upToDate === false ? { publicLinkStale: true } : {}),
    ...(marketplacePublicLinkPinnedAt(facts.publicShare?.updatedAt)
      ? {
          publicLinkPinnedAt: marketplacePublicLinkPinnedAt(
            facts.publicShare?.updatedAt,
          ),
        }
      : {}),
    ...(facts.updatedAt ? { publishedAt: facts.updatedAt } : {}),
    ...(facts.unpublishedChanges === undefined
      ? {}
      : { unpublishedChanges: facts.unpublishedChanges }),
    ...(link ? { link } : {}),
  };
}

export function existingShareOwnerAudience(
  existing:
    | Pick<ShareResourceExistingShare, 'audience' | 'target' | 'targetAudience'>
    | undefined,
): 'team' | 'organization' | undefined {
  return (
    existing?.targetAudience ??
    (existing?.audience === 'team' || existing?.audience === 'organization'
      ? existing.audience
      : existing?.target?.organizationId !== undefined
        ? 'team'
        : undefined)
  );
}

export function publicAudienceLocked(
  existing:
    | Pick<ShareResourceExistingShare, 'audience' | 'target' | 'targetAudience'>
    | undefined,
  personalOrganizationId: string | null,
): boolean {
  const target = existing?.target;
  if (!existing || !target) return false;
  const kind = existingShareOwnerAudience(existing);
  if (kind === undefined) return true;
  const organizationId =
    kind === 'organization' ? target.id : target.organizationId;
  return (
    personalOrganizationId === null ||
    organizationId === undefined ||
    organizationId.toLowerCase() !== personalOrganizationId.toLowerCase()
  );
}

export interface ShareOwnerFields {
  readonly shareScope: ShareScope;
  readonly teamId?: string;
  readonly organizationId?: string;
}

export function shareOwnerFields(
  input: Pick<ShareResourceShareInput, 'scope' | 'teamId' | 'organizationId'>,
  _existing?: Pick<
    ExistingShareFacts,
    'shareScope' | 'owner' | 'publicShare'
  > | null,
): ShareOwnerFields {
  void _existing;
  if (input.scope === 'team') {
    return {
      shareScope: 'team',
      ...(input.teamId ? { teamId: input.teamId } : {}),
    };
  }
  if (input.scope === 'organization') {
    return {
      shareScope: 'organization',
      ...(input.organizationId ? { organizationId: input.organizationId } : {}),
    };
  }
  return { shareScope: 'private' };
}

export interface ExistingShareAudienceLabel {
  readonly audience: 'team' | 'organization' | 'public';
  readonly teamName?: string;
  readonly personal?: boolean;
}

export function existingShareAudienceLabel(
  facts: ExistingShareFacts,
  personalOrganizationId: string | null = null,
): ExistingShareAudienceLabel | null {
  const existing = deriveExistingShare(facts, personalOrganizationId);
  if (!existing || existing.audience === 'private') return null;
  if (existing.audience !== 'team')
    return {
      audience: existing.audience,
      ...(existing.audience === 'organization' &&
      facts.owner?.type === 'organization' &&
      facts.owner.id === personalOrganizationId
        ? { personal: true }
        : {}),
    };
  const teamName = facts.owner?.name;
  return {
    audience: 'team',
    ...(teamName ? { teamName } : {}),
  };
}
