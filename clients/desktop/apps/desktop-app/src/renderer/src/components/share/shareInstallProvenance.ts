import type {
  PublicSkillShareSnapshot,
  ScopedShareProvenance,
} from '@canopy/protocol/share-deep-link';
import { resourceOwnerContext } from '@canopy/protocol/resource-owner';
import { normalizePersonalOrganizationId } from '@canopy/protocol/workspace-context';
import {
  shareAttributionParts,
  type ShareAttributionPart,
  type SkillInstallScope,
} from '@canopy/ui-app/sharing/share-install-copy';
import { shareAudienceLabelText } from '@canopy/ui-shared/components';

type SkillProvenanceFacts = Pick<
  PublicSkillShareSnapshot,
  'sharedBy' | 'authorUsername' | 'scopedShare' | 'sourceRemoteId'
>;

interface ScopedShareFacts {
  readonly sharedBy?: ScopedShareProvenance;
  readonly authorUsername: string | null;
}

function isPersonalOrganization(
  organizationId: string,
  personalOrganizationId: string | null,
): boolean {
  const personal = normalizePersonalOrganizationId(personalOrganizationId);
  return (
    personal !== null &&
    normalizePersonalOrganizationId(organizationId) === personal
  );
}

export function scopedShareAttribution(
  snapshot: ScopedShareFacts,
  personalOrganizationId: string | null,
): readonly ShareAttributionPart[] {
  const provenance = snapshot.sharedBy;
  if (provenance === undefined) {
    return shareAttributionParts({ sharerName: snapshot.authorUsername });
  }
  const { owner, shareScope } = provenance;
  const personal =
    owner.type === 'organization' &&
    isPersonalOrganization(owner.id, personalOrganizationId);
  const ownerName =
    owner.type === 'team'
      ? owner.organization.name
      : owner.type === 'organization' && !personal
        ? owner.name
        : null;
  return shareAttributionParts({
    sharerName: provenance.name,
    ownerName,
    audienceLabel: shareAudienceLabelText(shareScope, null, personal),
    audienceName: owner.type === 'team' ? owner.name : null,
  });
}

export function skillShareInstallScope(
  snapshot: SkillProvenanceFacts,
  personalOrganizationId: string | null,
): SkillInstallScope {
  if (snapshot.scopedShare !== true) return { kind: 'all-contexts' };
  if (snapshot.sourceRemoteId === undefined) {
    return snapshot.sharedBy !== undefined
      ? { kind: 'all-contexts' }
      : { kind: 'unknown' };
  }
  const owner = snapshot.sharedBy?.owner;
  if (owner === undefined) return { kind: 'organization', name: null };
  const context = resourceOwnerContext(owner);
  if (context === 'global') return { kind: 'all-contexts' };
  if (context === 'personal') return { kind: 'personal' };
  if (isPersonalOrganization(context.organizationId, personalOrganizationId)) {
    return { kind: 'personal' };
  }
  return {
    kind: 'organization',
    name:
      owner.type === 'team'
        ? owner.organization.name
        : owner.type === 'organization'
          ? owner.name
          : null,
  };
}
